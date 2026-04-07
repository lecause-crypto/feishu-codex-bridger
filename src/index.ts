import 'dotenv/config';

import * as lark from '@larksuiteoapi/node-sdk';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { consumePendingBridgeRestart, handleCommand } from './command/commandHandlers';
import type { CodexProgressUpdate } from './command/codexRunner';
import { getTypingEmojiType, getWaitingEmojiType } from './config/projects';
import { extractTextContent, parseCommandText } from './message/messageParser';
import { getAppState } from './state/appState';
import { hasSeenMessage, rememberMessage } from './state/messageDeduper';

type ReceiveMessageEvent = {
  sender?: {
    sender_type?: string;
  };
  message: {
    message_id?: string;
    chat_id: string;
    content: string;
    message_type?: string;
  };
};

type ProgressCardState = 'processing' | 'completed' | 'failed';

let codexTaskQueue: Promise<void> = Promise.resolve();
let codexPendingCount = 0;

const BOT_PID_FILE = resolve(process.cwd(), '.runtime', 'bot.pid');
const RESTART_REQUEST_FILE = resolve(process.cwd(), '.runtime', 'restart.request');
const RESTART_HANDOFF_TIMEOUT_MS = 15_000;
const RESTART_HANDOFF_POLL_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function readTrackedBotPid(): string | null {
  if (!existsSync(BOT_PID_FILE)) {
    return null;
  }

  try {
    const pidText = readFileSync(BOT_PID_FILE, 'utf8').trim();
    return pidText || null;
  } catch {
    return null;
  }
}

function isPidAlive(pidText: string | null): boolean {
  if (!pidText) {
    return false;
  }

  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForRestartHandoff(previousPid: string | null): Promise<string | null> {
  const deadline = Date.now() + RESTART_HANDOFF_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const nextPid = readTrackedBotPid();
    if (nextPid && nextPid !== previousPid && isPidAlive(nextPid)) {
      return nextPid;
    }

    await sleep(RESTART_HANDOFF_POLL_MS);
  }

  return null;
}

async function restartBridgeProcess(): Promise<boolean> {
  if (process.env.FEISHU_BOT_SUPERVISED === '1') {
    writeFileSync(RESTART_REQUEST_FILE, String(Date.now()), 'utf8');
    console.log('[feishu] bridge restart requested via supervisor');
    await sleep(300);
    process.exit(0);
    return true;
  }

  const scriptPath = resolve(process.cwd(), 'start-feishu-bot.ps1');
  const previousPid = readTrackedBotPid();

  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      '-Restart',
    ],
    {
      cwd: process.cwd(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    },
  );

  child.unref();
  console.log(
    `[feishu] bridge restart launched pid=${child.pid ?? 'unknown'} previousTrackedPid=${previousPid ?? 'none'}`,
  );

  const replacementPid = await waitForRestartHandoff(previousPid);
  if (!replacementPid) {
    console.warn('[feishu] bridge restart handoff failed; current instance remains active');
    return false;
  }

  console.log(`[feishu] bridge restart handoff confirmed replacementPid=${replacementPid}`);
  await sleep(500);
  process.exit(0);
  return true;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env: ${name}`);
  }
  return value;
}

function previewText(text: string, maxChars = 120): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }

  return `${normalized.slice(0, maxChars)}...`;
}

function encodeTextContent(text: string): string {
  return JSON.stringify({ text });
}

function encodeCardContent(card: unknown): string {
  return JSON.stringify(card);
}

async function sendTextMessage(client: lark.Client, chatId: string, text: string): Promise<void> {
  console.log(`[feishu] outbound text chatId=${chatId} chars=${text.length} preview=${JSON.stringify(previewText(text))}`);
  await client.im.v1.message.create({
    params: {
      receive_id_type: 'chat_id',
    },
    data: {
      receive_id: chatId,
      msg_type: 'text',
      content: encodeTextContent(text),
    },
  });
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return typeof error === 'string' ? error : 'unknown error';
}

function escapeCardMarkdown(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function buildProgressCard(state: ProgressCardState, bodyText: string) {
  const normalizedBody = bodyText.trim() || (state === 'processing' ? 'Processing...' : 'No content.');
  const title =
    state === 'processing' ? 'Codex Processing' : state === 'completed' ? 'Codex Complete' : 'Codex Failed';
  const template = state === 'processing' ? 'blue' : state === 'completed' ? 'green' : 'red';

  return {
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      template,
      title: {
        tag: 'plain_text',
        content: title,
      },
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: escapeCardMarkdown(normalizedBody),
        },
      },
    ],
  };
}

async function sendInteractiveCardMessage(
  client: lark.Client,
  chatId: string,
  card: unknown,
): Promise<string | null> {
  const result = await client.im.v1.message.create({
    params: {
      receive_id_type: 'chat_id',
    },
    data: {
      receive_id: chatId,
      msg_type: 'interactive',
      content: encodeCardContent(card),
    },
  });

  const messageId = result.data?.message_id ?? null;
  console.log(`[card] created chatId=${chatId} messageId=${messageId ?? 'null'}`);
  return messageId;
}

async function patchInteractiveCardMessage(
  client: lark.Client,
  messageId: string,
  card: unknown,
): Promise<void> {
  await client.im.v1.message.patch({
    path: {
      message_id: messageId,
    },
    data: {
      content: encodeCardContent(card),
    },
  });
  console.log(`[card] patched messageId=${messageId}`);
}

async function addReaction(
  client: lark.Client,
  messageId: string,
  emojiType: string,
  stage: 'waiting' | 'processing',
): Promise<string | null> {
  try {
    const result = await client.im.v1.messageReaction.create({
      path: {
        message_id: messageId,
      },
      data: {
        reaction_type: {
          emoji_type: emojiType,
        },
      },
    });

    const reactionId = result.data?.reaction_id;
    if (!reactionId) {
      console.warn(
        `[reaction] add succeeded but reaction_id is empty messageId=${messageId} emoji=${emojiType} stage=${stage}`,
      );
      return null;
    }

    console.log(
      `[reaction] added messageId=${messageId} reactionId=${reactionId} emoji=${emojiType} stage=${stage}`,
    );
    return reactionId;
  } catch (error) {
    console.warn(
      `[reaction] add failed messageId=${messageId} emoji=${emojiType} stage=${stage} error=${getErrorMessage(error)}`,
    );
    return null;
  }
}

async function removeReaction(
  client: lark.Client,
  messageId: string,
  reactionId: string,
): Promise<void> {
  try {
    await client.im.v1.messageReaction.delete({
      path: {
        message_id: messageId,
        reaction_id: reactionId,
      },
    });
    console.log(`[reaction] removed messageId=${messageId} reactionId=${reactionId}`);
  } catch (error) {
    console.warn(
      `[reaction] remove failed messageId=${messageId} reactionId=${reactionId} error=${getErrorMessage(error)}`,
    );
  }
}

function enqueueCodexTask<T>(task: () => Promise<T>): Promise<T> {
  const run = codexTaskQueue.then(task);
  codexTaskQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function createProgressMessageController(client: lark.Client, chatId: string) {
  let cardMessageId: string | null = null;
  let latestAgentText = '';
  let emittedLength = 0;
  const statusLines: string[] = [];
  const cardLines: string[] = [];
  let sendChain: Promise<void> = Promise.resolve();

  const queue = (task: () => Promise<void>) => {
    sendChain = sendChain.then(task, task);
    return sendChain;
  };

  const extractCompleteChunks = (text: string): { chunks: string[]; consumedLength: number } => {
    const chunks: string[] = [];
    let start = 0;
    let consumedLength = 0;

    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (char === '\n' || char === '。' || char === '！' || char === '？' || char === '!' || char === '?') {
        const chunk = text.slice(start, index + 1).trim();
        if (chunk) {
          chunks.push(chunk);
        }
        start = index + 1;
        consumedLength = start;
      }
    }

    return { chunks, consumedLength };
  };

  const renderBody = () => {
    const sections: string[] = [];

    if (statusLines.length > 0) {
      sections.push(statusLines.join('\n'));
    }

    if (cardLines.length > 0) {
      sections.push(cardLines.join('\n\n'));
    }

    if (sections.length === 0) {
      return 'Processing...';
    }

    return sections.join('\n\n');
  };

  const queuePatch = () => {
    void queue(async () => {
      if (!cardMessageId) {
        return;
      }

      try {
        await patchInteractiveCardMessage(client, cardMessageId, buildProgressCard('processing', renderBody()));
      } catch (error) {
        console.warn(`[card] patch failed messageId=${cardMessageId} error=${getErrorMessage(error)}`);
      }
    });
  };

  return {
    async start(): Promise<void> {
      await queue(async () => {
        try {
          cardMessageId = await sendInteractiveCardMessage(client, chatId, buildProgressCard('processing', 'Processing...'));
        } catch (error) {
          cardMessageId = null;
          console.warn(`[card] create failed error=${getErrorMessage(error)}`);
        }
      });
    },
    update(update: CodexProgressUpdate) {
      if (update.source === 'status') {
        const statusText = update.text.replace(/\r\n/g, '\n').trim();
        if (!statusText || !statusText.startsWith('Retrying upstream connection')) {
          return;
        }

        if (statusLines[statusLines.length - 1] === statusText) {
          return;
        }

        statusLines.push(statusText);
        queuePatch();
        return;
      }

      if (update.source !== 'agent_message') {
        return;
      }

      const nextText = update.text.replace(/\r\n/g, '\n');
      if (!nextText.startsWith(latestAgentText)) {
        latestAgentText = nextText;
        emittedLength = 0;
        cardLines.length = 0;
      } else {
        latestAgentText = nextText;
      }

      const unseen = latestAgentText.slice(emittedLength);
      const { chunks: completeChunks, consumedLength } = extractCompleteChunks(unseen);
      if (completeChunks.length === 0) {
        return;
      }

      emittedLength += consumedLength;

      for (const chunk of completeChunks) {
        cardLines.push(chunk);
      }

      queuePatch();
    },
    async finish(finalReplyText: string): Promise<void> {
      await sendChain;
      console.log(`[card] preserved messageId=${cardMessageId ?? 'null'} finalChars=${finalReplyText.length}`);
    },
    async fail(message: string): Promise<void> {
      await sendChain;

      if (!cardMessageId) {
        return;
      }

      try {
        await patchInteractiveCardMessage(client, cardMessageId, buildProgressCard('failed', message));
        console.log(`[card] failed state set messageId=${cardMessageId}`);
      } catch (error) {
        console.warn(`[card] failed state patch error messageId=${cardMessageId} error=${getErrorMessage(error)}`);
      }
    },
  };
}

async function handleInboundMessage(client: lark.Client, data: ReceiveMessageEvent): Promise<void> {
  if (data.sender?.sender_type !== 'user') {
    return;
  }

  if (data.message.message_type !== 'text') {
    return;
  }

  const messageId = data.message.message_id;
  if (messageId) {
    if (hasSeenMessage(messageId)) {
      console.log(`[feishu] duplicate ignored messageId=${messageId}`);
      return;
    }

    rememberMessage(messageId);
  }

  const text = extractTextContent(data.message.content);
  const command = parseCommandText(text);
  const trimmedText = text.trim();
  console.log(
    `[feishu] inbound messageId=${messageId ?? '(none)'} chatId=${data.message.chat_id} command=${command?.name ?? 'codex'} chars=${trimmedText.length} preview=${JSON.stringify(previewText(trimmedText))}`,
  );

  const effectiveCommand = command ?? {
    rawText: trimmedText,
    name: 'codex',
    args: [trimmedText],
  };

  const processMessage = async () => {
    try {
      const replyText = await handleCommand(effectiveCommand);
      await sendTextMessage(client, data.message.chat_id, replyText);
      if (consumePendingBridgeRestart()) {
        const restarted = await restartBridgeProcess();
        if (!restarted) {
          await sendTextMessage(
            client,
            data.message.chat_id,
            'Bridge restart failed. Current instance is still running.',
          );
        }
      }
    } catch (error) {
      console.error(`[feishu] command failed command=${effectiveCommand.name} error=${getErrorMessage(error)}`);
      await sendTextMessage(
        client,
        data.message.chat_id,
        'Command execution failed. Please try again later.',
      );
    }
  };

  if (effectiveCommand.name !== 'codex') {
    await processMessage();
    return;
  }

  const shouldMarkWaiting = codexPendingCount > 0;
  codexPendingCount += 1;
  const typingEmojiType = getTypingEmojiType();
  const waitingEmojiType = getWaitingEmojiType();

  const waitingReactionPromise: Promise<string | null> =
    shouldMarkWaiting && messageId
      ? addReaction(client, messageId, waitingEmojiType, 'waiting')
      : Promise.resolve(null);

  try {
    await enqueueCodexTask(async () => {
      let waitingReactionId: string | null = null;
      let typingReactionId: string | null = null;
      const progress = createProgressMessageController(client, data.message.chat_id);

      try {
        waitingReactionId = await waitingReactionPromise;

        if (messageId && waitingReactionId) {
          await removeReaction(client, messageId, waitingReactionId);
        }

        if (messageId) {
          typingReactionId = await addReaction(client, messageId, typingEmojiType, 'processing');
        }

        await progress.start();

        try {
          const replyText = await handleCommand(effectiveCommand, {
            onCodexProgress(update) {
              progress.update(update);
            },
          });
          await progress.finish(replyText);
          await sendTextMessage(client, data.message.chat_id, replyText);
        } catch (error) {
          console.error(`[feishu] command failed command=${effectiveCommand.name} error=${getErrorMessage(error)}`);
          const failureText = 'Command execution failed. Please try again later.';
          await progress.fail(failureText);
          await sendTextMessage(client, data.message.chat_id, failureText);
        }
      } finally {
        if (messageId && typingReactionId) {
          await removeReaction(client, messageId, typingReactionId);
        }
      }
    });
  } finally {
    codexPendingCount = Math.max(0, codexPendingCount - 1);
  }
}

async function main() {
  const baseConfig = {
    appId: requiredEnv('FEISHU_APP_ID'),
    appSecret: requiredEnv('FEISHU_APP_SECRET'),
    appType: lark.AppType.SelfBuild,
    domain: lark.Domain.Feishu,
  };

  const client = new lark.Client(baseConfig);
  const wsClient = new lark.WSClient({
    ...baseConfig,
    loggerLevel: lark.LoggerLevel.info,
  });

  const initialState = getAppState();
  console.log(`[feishu] bot starting pid=${process.pid} project=${initialState.currentProject}`);

  if (!existsSync(initialState.currentWorkdir)) {
    console.warn(
      `warning: default workdir does not exist yet: ${initialState.currentWorkdir}. Please update projects.yaml.`,
    );
  }

  const eventDispatcher = new lark.EventDispatcher({}).register({
    'im.message.receive_v1': (data: ReceiveMessageEvent) => void handleInboundMessage(client, data),
  });

  await wsClient.start({
    eventDispatcher,
  });

  console.log('[feishu] ws bot started');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});

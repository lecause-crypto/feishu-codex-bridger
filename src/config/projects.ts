import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface ProjectConfig {
  name: string;
  workdir: string;
  description: string;
}

export interface ModelProfileConfig {
  name: string;
  model: string;
  reasoningEffort: string;
  description: string;
}

export interface ProjectSettings {
  defaultProject: string;
  defaultModelProfile: string;
  defaultExecutionMode: 'safe' | 'unsafe';
  defaultThreadStartMode: 'new' | 'resume-last';
  typingEmojiType: string;
  waitingEmojiType: string;
  projects: Record<string, ProjectConfig>;
  modelProfiles: Record<string, ModelProfileConfig>;
}

const PROJECTS_FILE = resolve(process.cwd(), 'projects.yaml');
const PROJECTS_SAMPLE_FILE = resolve(process.cwd(), 'projects.yaml.example');

function stripQuotes(value: string): string {
  const trimmed = value.trim();

  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }

  return trimmed;
}

function parseProjectSettings(content: string): ProjectSettings {
  const settings: ProjectSettings = {
    defaultProject: '',
    defaultModelProfile: '',
    defaultExecutionMode: 'safe',
    defaultThreadStartMode: 'new',
    typingEmojiType: 'Typing',
    waitingEmojiType: 'Pin',
    projects: {},
    modelProfiles: {},
  };

  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let currentSection: '' | 'projects' | 'modelProfiles' = '';
  let currentEntryName = '';

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, '');
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const indent = line.match(/^\s*/)?.[0].length ?? 0;

    if (indent === 0 && trimmed.startsWith('defaultProject:')) {
      settings.defaultProject = stripQuotes(trimmed.slice('defaultProject:'.length));
      continue;
    }

    if (indent === 0 && trimmed.startsWith('defaultModelProfile:')) {
      settings.defaultModelProfile = stripQuotes(trimmed.slice('defaultModelProfile:'.length));
      continue;
    }

    if (indent === 0 && trimmed.startsWith('defaultExecutionMode:')) {
      const mode = stripQuotes(trimmed.slice('defaultExecutionMode:'.length));
      if (mode !== 'safe' && mode !== 'unsafe') {
        throw new Error(
          `defaultExecutionMode must be "safe" or "unsafe" in ${PROJECTS_FILE}`,
        );
      }
      settings.defaultExecutionMode = mode;
      continue;
    }

    if (indent === 0 && trimmed.startsWith('defaultThreadStartMode:')) {
      const mode = stripQuotes(trimmed.slice('defaultThreadStartMode:'.length));
      if (mode !== 'new' && mode !== 'resume-last') {
        throw new Error(
          `defaultThreadStartMode must be "new" or "resume-last" in ${PROJECTS_FILE}`,
        );
      }
      settings.defaultThreadStartMode = mode;
      continue;
    }

    if (indent === 0 && trimmed.startsWith('typingEmojiType:')) {
      settings.typingEmojiType = stripQuotes(trimmed.slice('typingEmojiType:'.length));
      continue;
    }

    if (indent === 0 && trimmed.startsWith('waitingEmojiType:')) {
      settings.waitingEmojiType = stripQuotes(trimmed.slice('waitingEmojiType:'.length));
      continue;
    }

    if (indent === 0 && trimmed === 'projects:') {
      currentSection = 'projects';
      currentEntryName = '';
      continue;
    }

    if (indent === 0 && trimmed === 'modelProfiles:') {
      currentSection = 'modelProfiles';
      currentEntryName = '';
      continue;
    }

    if (!currentSection) {
      continue;
    }

    if (indent === 2 && trimmed.endsWith(':')) {
      currentEntryName = stripQuotes(trimmed.slice(0, -1));

      if (currentSection === 'projects') {
        settings.projects[currentEntryName] = {
          name: currentEntryName,
          workdir: '',
          description: '',
        };
      } else if (currentSection === 'modelProfiles') {
        settings.modelProfiles[currentEntryName] = {
          name: currentEntryName,
          model: '',
          reasoningEffort: '',
          description: '',
        };
      }
      continue;
    }

    if (!currentEntryName || indent < 4) {
      continue;
    }

    const separatorIndex = trimmed.indexOf(':');
    if (separatorIndex < 0) {
      continue;
    }

    const key = trimmed.slice(0, separatorIndex).trim();
    const value = stripQuotes(trimmed.slice(separatorIndex + 1));

    if (currentSection === 'projects') {
      const project = settings.projects[currentEntryName];

      if (key === 'workdir') {
        project.workdir = value;
      } else if (key === 'description') {
        project.description = value;
      }
    } else if (currentSection === 'modelProfiles') {
      const modelProfile = settings.modelProfiles[currentEntryName];

      if (key === 'model') {
        modelProfile.model = value;
      } else if (key === 'reasoningEffort') {
        modelProfile.reasoningEffort = value;
      } else if (key === 'description') {
        modelProfile.description = value;
      }
    }
  }

  if (!settings.defaultProject) {
    throw new Error(`Missing defaultProject in ${PROJECTS_FILE}`);
  }

  if (!settings.projects[settings.defaultProject]) {
    throw new Error(
      `Default project "${settings.defaultProject}" not found in ${PROJECTS_FILE}`,
    );
  }

  if (!settings.defaultModelProfile) {
    throw new Error(`Missing defaultModelProfile in ${PROJECTS_FILE}`);
  }

  if (!settings.modelProfiles[settings.defaultModelProfile]) {
    throw new Error(
      `Default model profile "${settings.defaultModelProfile}" not found in ${PROJECTS_FILE}`,
    );
  }

  for (const project of Object.values(settings.projects)) {
    if (!project.workdir) {
      throw new Error(`Project "${project.name}" is missing workdir in ${PROJECTS_FILE}`);
    }
    if (!project.description) {
      project.description = project.name;
    }
  }

  for (const modelProfile of Object.values(settings.modelProfiles)) {
    if (!modelProfile.model) {
      throw new Error(`Model profile "${modelProfile.name}" is missing model in ${PROJECTS_FILE}`);
    }
    if (!modelProfile.reasoningEffort) {
      throw new Error(
        `Model profile "${modelProfile.name}" is missing reasoningEffort in ${PROJECTS_FILE}`,
      );
    }
    if (!modelProfile.description) {
      modelProfile.description = `${modelProfile.model} (${modelProfile.reasoningEffort})`;
    }
  }

  return settings;
}

export function loadProjectSettings(): ProjectSettings {
  try {
    const content = readFileSync(PROJECTS_FILE, 'utf8');
    return parseProjectSettings(content);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Unknown error while reading projects.yaml';

    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      throw new Error(
        `Missing ${PROJECTS_FILE}. Copy ${PROJECTS_SAMPLE_FILE} to projects.yaml and update the local workdir paths.`,
      );
    }

    throw new Error(`Failed to load ${PROJECTS_FILE}: ${message}`);
  }
}

export function getDefaultProjectName(): string {
  return loadProjectSettings().defaultProject;
}

export function getProjectConfig(name: string): ProjectConfig | undefined {
  return loadProjectSettings().projects[name];
}

export function getDefaultModelProfileName(): string {
  return loadProjectSettings().defaultModelProfile;
}

export function getDefaultExecutionMode(): 'safe' | 'unsafe' {
  return loadProjectSettings().defaultExecutionMode;
}

export function getDefaultThreadStartMode(): 'new' | 'resume-last' {
  return loadProjectSettings().defaultThreadStartMode;
}

export function getTypingEmojiType(): string {
  return loadProjectSettings().typingEmojiType;
}

export function getWaitingEmojiType(): string {
  return loadProjectSettings().waitingEmojiType;
}

export function getModelProfileConfig(name: string): ModelProfileConfig | undefined {
  return loadProjectSettings().modelProfiles[name];
}

export function listProjectNames(): string[] {
  return Object.keys(loadProjectSettings().projects);
}

export function formatProjectNames(): string {
  return listProjectNames().join(', ');
}

export function listModelProfileNames(): string[] {
  return Object.keys(loadProjectSettings().modelProfiles);
}

export function formatModelProfileNames(): string {
  return listModelProfileNames().join(', ');
}

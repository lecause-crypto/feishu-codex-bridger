import {
  getDefaultExecutionMode,
  getDefaultModelProfileName,
  getDefaultProjectName,
  getModelProfileConfig,
  getProjectConfig,
} from '../config/projects';

export interface AppState {
  currentProject: string;
  currentWorkdir: string;
  currentModelProfile: string;
  currentExecutionMode: 'safe' | 'unsafe';
}

export interface TransientState {
  lastCodexPrompt: string;
  lastCodexResult: string;
}

function resolveProject(name: string) {
  const project = getProjectConfig(name);

  if (!project) {
    throw new Error(`Project config not found: ${name}`);
  }

  return project;
}

const defaultProject = resolveProject(getDefaultProjectName());
const defaultModelProfile = resolveModelProfile(getDefaultModelProfileName());
const defaultExecutionMode = getDefaultExecutionMode();

function resolveModelProfile(name: string) {
  const modelProfile = getModelProfileConfig(name);

  if (!modelProfile) {
    throw new Error(`Model profile config not found: ${name}`);
  }

  return modelProfile;
}

const state: AppState = {
  currentProject: defaultProject.name,
  currentWorkdir: defaultProject.workdir,
  currentModelProfile: defaultModelProfile.name,
  currentExecutionMode: defaultExecutionMode,
};

const transientState: TransientState = {
  lastCodexPrompt: '',
  lastCodexResult: '',
};

export function getAppState(): AppState {
  return {
    ...state,
  };
}

export function syncCurrentProjectFromConfig(): AppState {
  const project = getProjectConfig(state.currentProject);
  const modelProfile = getModelProfileConfig(state.currentModelProfile);

  if (!project) {
    const defaultName = getDefaultProjectName();
    const defaultProjectConfig = resolveProject(defaultName);

    state.currentProject = defaultProjectConfig.name;
    state.currentWorkdir = defaultProjectConfig.workdir;
  } else {
    state.currentProject = project.name;
    state.currentWorkdir = project.workdir;
  }

  if (!modelProfile) {
    const defaultName = getDefaultModelProfileName();
    const defaultModelProfileConfig = resolveModelProfile(defaultName);
    state.currentModelProfile = defaultModelProfileConfig.name;
  } else {
    state.currentModelProfile = modelProfile.name;
  }

  return getAppState();
}

export function setCurrentProject(name: string): AppState {
  const project = resolveProject(name);

  state.currentProject = project.name;
  state.currentWorkdir = project.workdir;

  return getAppState();
}

export function setCurrentModelProfile(name: string): AppState {
  const modelProfile = resolveModelProfile(name);

  state.currentModelProfile = modelProfile.name;

  return getAppState();
}

export function setCurrentExecutionMode(mode: 'safe' | 'unsafe'): AppState {
  state.currentExecutionMode = mode;
  return getAppState();
}

export function resetCurrentProjectToDefault(): AppState {
  const project = resolveProject(getDefaultProjectName());
  const modelProfile = resolveModelProfile(getDefaultModelProfileName());
  const executionMode = getDefaultExecutionMode();

  state.currentProject = project.name;
  state.currentWorkdir = project.workdir;
  state.currentModelProfile = modelProfile.name;
  state.currentExecutionMode = executionMode;

  clearTransientState();

  return getAppState();
}

export function clearTransientState(): void {
  transientState.lastCodexPrompt = '';
  transientState.lastCodexResult = '';
}

export function recordCodexInteraction(prompt: string, result: string): void {
  transientState.lastCodexPrompt = prompt;
  transientState.lastCodexResult = result;
}

export function getTransientState(): TransientState {
  return {
    ...transientState,
  };
}

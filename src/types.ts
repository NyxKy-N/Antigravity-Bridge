export type ExecutionMode = "auto" | "accept-edits" | "plan";

export interface AppSecrets {
  adminPassphrase: string;
  bearerToken: string;
  staticOauthClientId: string;
  staticOauthClientSecret: string;
}

export interface AppConfig {
  port: number;
  host: string;
  publicUrl?: string;
  dataDir: string;
  allowedRoots: string[];
  agyBinOverride?: string;
  antigravityIdeDirOverride?: string;
  defaultWaitSeconds: number;
  secrets: AppSecrets;
}

export interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export interface AgyInitEvent {
  type: "init";
  conversationId: string;
  model?: string;
  cwd?: string;
  tools?: string[];
  permissionMode?: string;
  raw: Record<string, unknown>;
}

export interface AgyStepUpdateEvent {
  type: "step_update";
  conversationId?: string;
  stepIndex?: number;
  state?: string;
  stepType?: string;
  textDelta?: string;
  durationSeconds?: number;
  usage?: TokenUsage;
  raw: Record<string, unknown>;
}

export interface AgyResultEvent {
  type: "result";
  conversationId?: string;
  status: string;
  response: string;
  error?: string;
  durationSeconds?: number;
  numTurns?: number;
  usage?: TokenUsage;
  finishedReason?: string;
  raw: Record<string, unknown>;
}

export interface AgyRawEvent {
  type: "raw";
  line: string;
}

export type ParsedAgyEvent =
  | AgyInitEvent
  | AgyStepUpdateEvent
  | AgyResultEvent
  | AgyRawEvent;

export type TaskStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface TaskProgressEntry {
  timestamp: string;
  stepIndex?: number;
  stepType?: string;
  state?: string;
  message?: string;
}

export interface TaskRecord {
  taskId: string;
  status: TaskStatus;
  workingDir: string;
  promptPreview: string;
  mode: ExecutionMode;
  autoApprove: boolean;
  sandbox: boolean;
  model?: string;
  effort?: string;
  conversationId?: string;
  pid?: number;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  durationSeconds?: number;
  numTurns?: number;
  usage?: TokenUsage;
  responseText: string;
  streamingTextTail: string;
  errorText?: string;
  exitCode?: number | null;
  progress: TaskProgressEntry[];
  ideOpened?: boolean;
  ideOpenError?: string;
}

export interface ConversationSummary {
  id: string;
  size: string;
  modified: string;
  status: string;
  title: string;
}

export interface ModelInfo {
  id: string;
  displayName: string;
}

export interface OAuthClientRecord {
  clientId: string;
  clientSecretHash?: string;
  clientName?: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: "none" | "client_secret_post" | "client_secret_basic";
  createdAt: number;
  isStatic?: boolean;
}

export interface OAuthAccessTokenRecord {
  tokenHash: string;
  clientId: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
  createdAt: number;
  neverExpires?: boolean;
}

export interface OAuthRefreshTokenRecord {
  tokenHash: string;
  clientId: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
  createdAt: number;
  consumedAt?: number;
  neverExpires?: boolean;
}

export interface AuthContext {
  subject: string;
  clientId: string;
  scopes: string[];
  authMethod: "oauth" | "bearer" | "stdio";
}

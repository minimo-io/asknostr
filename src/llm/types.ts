export interface AgentGenerateRequest {
  systemPrompt: string;
  userPrompt: string;
  timeoutMs: number;
}

export interface AgentGenerateResponse {
  text: string;
  provider: string;
  model: string;
  latencyMs: number;
}

export interface AgentHealthStatus {
  ok: boolean;
  provider: string;
  detail: string;
}

export interface AgentProvider {
  readonly name: string;
  readonly model: string;
  generate(req: AgentGenerateRequest): Promise<AgentGenerateResponse>;
  healthCheck(): Promise<AgentHealthStatus>;
  close?(): Promise<void> | void;
}

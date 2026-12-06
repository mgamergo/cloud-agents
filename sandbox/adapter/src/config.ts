import { AgentModel } from "@ca/contracts";
import { z } from "zod";

/** Environment required by the adapter when it runs inside a platform sandbox. */
export const adapterEnvSchema = z.object({
  RUN_ID: z.uuid(),
  RUN_TOKEN: z.string().min(1),
  // Authorization carries the run token. Use ws:// and http:// only on the platform's private
  // sandbox network (Docker's internal network locally). Elsewhere use wss:// and https://.
  GATEWAY_URL: z.string().regex(/^wss?:\/\//),
  LLM_BASE_URL: z.url(),
  GIT_BASE_URL: z.url(),
  AGENT_MODEL: AgentModel,
  WORKSPACE: z.string().default("/workspace"),
  TOOL_OUTPUT_DIR: z.string().default("/tmp/tool-output"),
  COMMAND_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
});

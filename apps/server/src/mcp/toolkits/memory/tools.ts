import { OrchestratorMcpFailure } from "@sparky/contracts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Tool, Toolkit } from "effect/ai";
import * as SparkyMemory from "../../../memory/SparkyMemory.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Project.ProjectService,
    SparkyMemory.SparkyMemory,
  ],
};

const SaveTool = Tool.make("sparky_memory_save", {
  ...shared,
  description:
    "Remember a fact the user shared, so new chats start with it: a preference, a standing instruction, or a convention of this project. Save only what the user asked you to keep or clearly wants kept, never a secret or credential. `scope`: `global` (the user's own preferences, the default) or `project` (this project's conventions; needs a project thread).",
  parameters: Schema.Struct({
    title: Schema.String.annotate({ description: "A short label for the fact." }),
    content: Schema.String,
    category: Schema.optionalKey(Schema.String),
    importance: Schema.optionalKey(
      Schema.Number.annotate({ description: "1 (minor) to 5 (always matters). Default 3." }),
    ),
    scope: Schema.optionalKey(SparkyMemory.MemoryScope),
  }),
  success: SparkyMemory.MemoryRecord.mapFields(Struct.omit(["created_at", "updated_at", "source"])),
}).annotate(Tool.Destructive, false);

const ForgetTool = Tool.make("sparky_memory_forget", {
  ...shared,
  description:
    "Forget a fact Sparky remembered, by the `id` shown with it. Only when the user asks you to forget it or it is wrong.",
  parameters: Schema.Struct({ id: Schema.String }),
  success: Schema.Struct({ forgotten: Schema.Boolean }),
}).annotate(Tool.Destructive, true);

export const MemoryToolkit = Toolkit.make(SaveTool, ForgetTool);

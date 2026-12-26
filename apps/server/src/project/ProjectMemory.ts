import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  PROJECT_INSTRUCTIONS_FILE,
  PROJECT_MEMORY_FILE,
  ProjectMemoryError,
  type ProjectMemoryOwner,
  type ProjectMemoryReadInput,
  type ProjectMemoryReadResult,
  type ProjectMemoryWriteInput,
  type ProjectMemoryWriteResult,
  type ProjectWorker,
  type ProviderThreadId,
  type RunId,
} from "@sparky/contracts";
import type { AppContext } from "@sparky/provider-core/server/commanderContext";
import { writeFileStringAtomically } from "@sparky/shared/atomicWrite";
import * as KeyedLock from "@sparky/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as SparkyMemory from "../memory/SparkyMemory.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

const INDEX_MAX_LINES = 200;
const INDEX_MAX_BYTES = 16 * 1024;
// Codex truncates context entries over 4,000 bytes.
const ENTRY_MAX_BYTES = 3_600;
const HANDOFF_WORKERS = 40;
const HANDOFF_MESSAGES = 12;
const HANDOFF_MESSAGE_CHARS = 800;

/** These adapters keep no record of the context a session was sent, so it is kept here. */
const DRIVERS_WITHOUT_CONTEXT_RECORD: ReadonlySet<string> = new Set([
  "cursor",
  "muse",
  "opencode",
  "pi",
]);

export class ProjectMemory extends Context.Service<
  ProjectMemory,
  {
    readonly read: (
      input: ProjectMemoryReadInput,
    ) => Effect.Effect<ProjectMemoryReadResult, ProjectMemoryError>;
    readonly write: (
      input: ProjectMemoryWriteInput,
    ) => Effect.Effect<ProjectMemoryWriteResult, ProjectMemoryError>;
    /** What a coordinator or one of its workers is told; empty for every other thread. */
    readonly turnContext: (input: {
      readonly thread: OrchestrationV2AppThread;
      readonly run: OrchestrationV2Run;
      readonly providerThread: Pick<OrchestrationV2ProviderThread, "id" | "driver">;
      readonly message: { readonly text: string };
      readonly steering?: true;
    }) => Effect.Effect<AppContext>;
  }
>()("sparky/project/ProjectMemory") {}

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;

function splitBytes(text: string, maxBytes: number): ReadonlyArray<string> {
  const bytes = Buffer.from(text);
  const parts: Array<string> = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + maxBytes, bytes.length);
    // Never cut inside a UTF-8 character.
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    parts.push(bytes.toString("utf8", start, end));
    start = end;
  }
  return parts;
}

function bounded(file: string, contents: string): string {
  const lines = contents.split("\n").slice(0, INDEX_MAX_LINES).join("\n");
  const text = splitBytes(lines, INDEX_MAX_BYTES)[0] ?? "";
  return text === contents ? text : `${text}\n[Cut here: ${file} is longer than is sent.]`;
}

function entries(key: string, project: "instructions" | "notes", text: string): AppContext {
  const parts = splitBytes(text, ENTRY_MAX_BYTES);
  return parts.map((part, index) =>
    parts.length === 1
      ? { key, project, text: part }
      : {
          key: `${key}_${index + 1}`,
          project,
          text: `(Part ${index + 1} of ${parts.length})\n${part}`,
        },
  );
}

export const layer = Layer.effect(
  ProjectMemory,
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sparkyMemory = yield* SparkyMemory.make;
    const digest = yield* Digest.Digest;
    const locks = yield* KeyedLock.make<string>();
    const delivered = new Map<
      ProviderThreadId,
      { readonly revision: string; readonly runId: RunId }
    >();

    const revisionOf = (contents: string) =>
      digest
        .digest(Digest.sha256, new TextEncoder().encode(contents))
        .pipe(Effect.map(Base64Url.encode));
    const directoryOf = (owner: ProjectMemoryOwner) => {
      const [kind, id] =
        "projectId" in owner ? ["projects", owner.projectId] : ["threads", owner.threadId];
      // Clients choose ids, so one must stay a single path segment.
      return path.join(
        stateDir,
        "project-memory",
        kind!,
        encodeURIComponent(id!).replaceAll(".", "%2E"),
      );
    };
    const contentsOf = (filePath: string) =>
      fileSystem.readFileString(filePath).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(""),
        ),
      );
    const save = (filePath: string, contents: string) =>
      writeFileStringAtomically({ filePath, contents }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    const failure = (file: string, operation: "read" | "write") =>
      Effect.mapError((cause: unknown) => new ProjectMemoryError({ file, operation, cause }));

    const read: ProjectMemory["Service"]["read"] = Effect.fn("ProjectMemory.read")(
      function* ({ owner, file }) {
        const directory = directoryOf(owner);
        const filePath = path.join(directory, file);
        const contents = yield* contentsOf(filePath);
        const files = yield* fileSystem
          .readDirectory(directory)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
        return {
          path: filePath,
          contents,
          revision: yield* revisionOf(contents),
          files: files.filter((name) => name.endsWith(".md")).toSorted(),
        };
      },
      (effect, { file }) => effect.pipe(failure(file, "read")),
    );

    const write: ProjectMemory["Service"]["write"] = Effect.fn("ProjectMemory.write")(
      function* ({ owner, file, contents, expectedRevision }) {
        const filePath = path.join(directoryOf(owner), file);
        return yield* locks.withLock(
          filePath,
          Effect.gen(function* () {
            const current = yield* contentsOf(filePath);
            const result = { revision: yield* revisionOf(contents), backupPath: null };
            if (current === contents) return result;
            // A worker's copy has its original on the coordinator's environment.
            const conflicts =
              "projectId" in owner &&
              current !== "" &&
              (yield* revisionOf(current)) !== expectedRevision;
            if (!conflicts) {
              yield* save(filePath, contents);
              return result;
            }
            const stamp = DateTime.formatIso(yield* DateTime.now).replace(/[:.]/g, "-");
            const backupPath = filePath.replace(/\.md$/, `-conflict-${stamp}.md`);
            yield* save(backupPath, current);
            yield* save(filePath, contents);
            return { ...result, backupPath };
          }),
        );
      },
      (effect, { file }) => effect.pipe(failure(file, "write")),
    );

    /** The notes a thread works from: its own membership first, then that of the agent above it. */
    const membershipOf = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
      const rows = (yield* projects.list()).filter((row) => row.coordinator !== null);
      let current: OrchestrationV2AppThread | null = thread;
      while (current !== null) {
        const { id, lineage }: OrchestrationV2AppThread = current;
        const memberships = rows.flatMap((row) =>
          row.workers
            .filter((worker) => worker.threadId === id && worker.environmentId === undefined)
            .map((worker) => ({ row, linked: worker.linked })),
        );
        const row =
          rows.find((candidate) => candidate.coordinator?.threadId === id) ??
          memberships.find((membership) => membership.linked)?.row;
        if (row !== undefined) return { owner: { projectId: row.projectId }, workers: row.workers };
        if (memberships.length > 0) return null;
        const owner = { threadId: id };
        if (yield* fileSystem.exists(directoryOf(owner))) return { owner, workers: [] };
        current =
          lineage.relationshipToParent === "subagent" && lineage.parentThreadId !== null
            ? yield* projections.findThread(lineage.parentThreadId)
            : null;
      }
      return null;
    });

    const handoff = Effect.fnUntraced(function* (
      thread: OrchestrationV2AppThread,
      run: OrchestrationV2Run,
      members: ReadonlyArray<ProjectWorker>,
    ) {
      const { runs, subagents } = yield* projections.getThreadRecords(thread.id, [
        "runs",
        "subagents",
      ]);
      const workers = new Map<string, string>();
      for (const task of subagents.toSorted((left, right) =>
        DateTime.Order(left.updatedAt, right.updatedAt),
      )) {
        const id = task.childThreadId ?? task.remoteChild?.threadId ?? task.id;
        const result = task.result === null ? "" : `. ${clip(task.result, 200)}`;
        workers.delete(id);
        workers.set(id, `- ${task.title ?? "Worker"} (${id}): ${task.status}${result}`);
      }
      for (const member of members) {
        workers.delete(member.threadId);
        if (!member.linked) continue;
        const shell =
          member.environmentId === undefined
            ? yield* projections.getThreadShell(member.threadId)
            : null;
        workers.set(
          member.threadId,
          shell === null
            ? `- Thread ${member.threadId}, linked from another environment`
            : `- ${shell.title} (${shell.id}): ${shell.status}`,
        );
      }
      const messages = yield* projections.getTurnItemTail(thread.id, {
        runIds: runs
          .filter((entry) => entry.ordinal < run.ordinal && entry.status !== "rolled_back")
          .toSorted((left, right) => left.ordinal - right.ordinal)
          .slice(-HANDOFF_MESSAGES)
          .map((entry) => entry.id),
        types: ["user_message", "assistant_message"],
        limit: HANDOFF_MESSAGES,
      });
      return [
        `You are continuing this thread in a fresh session. sparky_thread_read on thread ${thread.id} shows its earlier history.`,
        "",
        "Workers:",
        ...(workers.size === 0 ? ["- None"] : [...workers.values()].slice(-HANDOFF_WORKERS)),
        "",
        "Most recent messages, oldest first:",
        ...messages
          .toReversed()
          .flatMap((item) =>
            item.type === "user_message" || item.type === "assistant_message"
              ? [
                  `- ${item.type === "user_message" ? "User" : "You"}: ${clip(item.text, HANDOFF_MESSAGE_CHARS)}`,
                ]
              : [],
          ),
      ].join("\n");
    });

    const sharedStanding = Effect.fnUntraced(function* (owner: ProjectMemoryOwner) {
      const directory = directoryOf(owner);
      const [instructions, notes] = yield* Effect.all([
        contentsOf(path.join(directory, PROJECT_INSTRUCTIONS_FILE)),
        contentsOf(path.join(directory, PROJECT_MEMORY_FILE)),
      ]);
      const guide =
        "projectId" in owner
          ? `Shared project memory, kept as Markdown files in ${directory}. ${PROJECT_MEMORY_FILE} below is the index; read a topic note there, such as decisions.md, when it applies. Record lasting decisions in a topic note and list it in the index. A later copy replaces this one.`
          : "Shared project memory, copied from the coordinator's environment. Topic notes stay there. Put lasting decisions in your result instead of editing files. A later copy replaces this one.";
      return [
        ...entries(
          "sparky_project_instructions",
          "instructions",
          `Standing instructions from the user for every agent on this project. A later copy replaces this one.\n\n${bounded(PROJECT_INSTRUCTIONS_FILE, instructions) || "None."}`,
        ),
        ...entries(
          "sparky_project_memory",
          "notes",
          `${guide}\n\n${bounded(PROJECT_MEMORY_FILE, notes) || "The index is empty."}`,
        ),
      ];
    });

    const rememberedContext = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
      if (!(yield* SparkyMemory.enabled)) return [];
      const row = yield* projects
        .get(thread.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      return yield* sparkyMemory.recall(Option.getOrUndefined(row)?.workspaceRoot);
    });

    const turnContext: ProjectMemory["Service"]["turnContext"] = Effect.fn(
      "ProjectMemory.turnContext",
    )(
      function* ({ thread, run, providerThread, message, steering }) {
        const membership = yield* membershipOf(thread);
        const remembered = yield* rememberedContext(thread);
        if (membership === null && remembered.length === 0) return [];
        const standing = [
          ...(membership === null ? [] : yield* sharedStanding(membership.owner)),
          ...remembered,
        ];
        const once =
          membership !== null && run.contextRollover === true && steering !== true
            ? entries(
                "sparky_project_handoff",
                "notes",
                yield* handoff(thread, run, membership.workers),
              )
            : [];
        if (
          !DRIVERS_WITHOUT_CONTEXT_RECORD.has(providerThread.driver) ||
          // Pi sends a command without its context, so this cannot count as delivered.
          message.text.trimStart().startsWith("/")
        ) {
          return [...standing, ...once];
        }
        const last = delivered.get(providerThread.id);
        const { runs, turnItems } = yield* projections.getThreadRecords(
          thread.id,
          ["runs", "turnItems"],
          { runIds: [last?.runId ?? run.id], turnItemTypes: ["compaction"] },
        );
        // A compaction drops the context with the history.
        const revision = yield* revisionOf(
          [turnItems.length, ...standing.map((entry) => entry.text)].join("\n"),
        );
        const received =
          last?.revision === revision && (steering === true || runs[0]?.status === "completed");
        if (received) return once;
        delivered.set(providerThread.id, { revision, runId: run.id });
        return [...standing, ...once];
      },
      Effect.catch((cause) =>
        Effect.logWarning("Failed to read project memory.", { cause }).pipe(
          Effect.as<AppContext>([]),
        ),
      ),
    );

    return ProjectMemory.of({ read, write, turnContext });
  }),
);

export const layerEmpty = Layer.mock(ProjectMemory, { turnContext: () => Effect.succeed([]) });

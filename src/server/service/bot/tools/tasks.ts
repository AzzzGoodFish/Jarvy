import { Type } from "typebox";
import { describeSchedule, localIso, TASK_MINUTES_MIN } from "../../../shared/task.js";
import type { Task } from "../../../../contract/tasks.js";
import { ChatError } from "../../../shared/chat.js";
import { exportJsonToTempFile, ListQueryFields, paginateList } from "./list-query.js";
import { tool } from "./registry.js";

const TASKS_MAX_BYTES = 7_000;

const Clock = { hour: Type.Integer({ minimum: 0, maximum: 23 }), minute: Type.Integer({ minimum: 0, maximum: 59 }) };
const Schedule = Type.Union([
  Type.Object({ kind: Type.Literal("once"), at: Type.String({ minLength: 1, maxLength: 40, description: "ISO 8601; local time when it has no offset" }) }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("every"), minutes: Type.Integer({ minimum: TASK_MINUTES_MIN, maximum: 60 * 24 * 30, description: "Counted from when the task is made, or from when the interval changes" }) }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("daily"), ...Clock }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("weekly"), weekday: Type.Integer({ minimum: 0, maximum: 6, description: "0 is Sunday" }), ...Clock }, { additionalProperties: false }),
], { description: `When it runs, in this machine's local time: once at a time, every N minutes (${TASK_MINUTES_MIN} at the least), daily at hour:minute, or weekly on a weekday at hour:minute` });
const Id = Type.String({ minLength: 1, maxLength: 80, description: "The task's id, from tasks.list or a <task> in your batch" });
const Fields = {
  name: Type.String({ minLength: 1, maxLength: 80, description: "A short name, such as Morning news" }),
  instruction: Type.String({ minLength: 1, maxLength: 8000, description: "What to do each time, in full: you get it back when the task is due, so write it for your future self" }),
};
const ByID = Type.Object({ id: Id }, { additionalProperties: false });

/** How a Bot reads a task. */
export function taskRow(task: Task, full = false) {
  return { id: task.id, name: task.name, schedule: describeSchedule(task.schedule), state: task.state,
    ...(task.nextRunAt !== null ? { next: localIso(task.nextRunAt) } : {}), ...(task.lastRunAt !== null ? { last: localIso(task.lastRunAt) } : {}),
    ...(full ? { instruction: task.instruction } : {}) };
}
/** The tasks tools (A58): each Bot manages its own scheduled tasks, including those its owner made for it. */
export const taskTools = [
  tool("tasks.list", {
    summary: "List your scheduled tasks (active and paused by default; supports state, query, limit/offset, and to_file).",
    detail: "List your scheduled tasks: each one's id, name, schedule, state (active, paused or done), next and last run. Times are this machine's local time, which timeZone names. By default state='open' shows active and paused tasks and reports doneCount; pass state='done' or 'all' to view finished tasks, query to filter, limit/offset to paginate, or to_file=true to export to temp/.",
  },
    Type.Object({
      state: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("active"), Type.Literal("paused"), Type.Literal("done"), Type.Literal("all")], {
        description: "Filter by task state: open (active+paused, default), active, paused, done, or all",
      })),
      ...ListQueryFields,
    }, { additionalProperties: false }), async (input, context, { signal }) => {
    const all = context.scope.tasks.list(context.bot);
    const doneCount = all.filter(task => task.state === "done").length;
    const stateFilter = input.state ?? "open";
    const q = input.query?.trim().toLowerCase();
    const filtered = all
      .filter(task => {
        if (stateFilter === "open" && task.state === "done") return false;
        if (stateFilter !== "open" && stateFilter !== "all" && task.state !== stateFilter) return false;
        if (q && !`${task.name} ${describeSchedule(task.schedule)}`.toLowerCase().includes(q)) return false;
        return true;
      })
      .map(task => taskRow(task));
    const meta = { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, now: localIso(Date.now()) };
    if (input.to_file) {
      return exportJsonToTempFile(context.scope.workspace, "tasks", { ...meta, tasks: filtered }, filtered.length, signal);
    }
    const page = paginateList(filtered, { offset: input.offset, limit: input.limit, defaultLimit: 50, maxBytes: TASKS_MAX_BYTES });
    return {
      ...meta,
      tasks: page.items,
      total: page.total,
      ...(stateFilter === "open" && doneCount ? { doneCount } : {}),
      ...(page.hasMore ? { hasMore: true, nextOffset: page.nextOffset } : {}),
    };
  }),
  tool("tasks.get", "One of your scheduled tasks in full, with its instruction.",
    ByID, ({ id }, context) => {
    const task = context.scope.tasks.get(context.bot, id);
    if (!task) throw new ChatError(404, "Task not found; see tasks.list");
    return taskRow(task, true);
  }),
  tool("tasks.create", {
    summary: "Schedule a one-off or recurring task for yourself (delivered as <task> when due).",
    detail: "Schedule a task for yourself. When it is due you get its instruction in a batch, as a <task>, and do it then; it never interrupts a turn, it waits for it to end. Runs missed while this chat platform was not running are skipped.",
  },
    Type.Object({ ...Fields, schedule: Schedule }, { additionalProperties: false }), (input, context) => taskRow(context.scope.tasks.create(context.bot, input), true)),
  tool("tasks.update", {
    summary: "Update a scheduled task's name, instruction, or schedule.",
    detail: "Change one of your tasks; give only what changes. A new schedule counts from now; an interval left as it was keeps its rhythm.",
  },
    Type.Object({ id: Id, name: Type.Optional(Fields.name), instruction: Type.Optional(Fields.instruction), schedule: Type.Optional(Schedule) }, { additionalProperties: false }), ({ id, ...changes }, context) => taskRow(context.scope.tasks.update(context.bot, id, changes), true)),
  tool("tasks.pause", "Stop a task from running until you resume it; it stays in the list.",
    ByID, ({ id }, context) => taskRow(context.scope.tasks.setState(context.bot, id, "paused"))),
  tool("tasks.resume", "Start a paused task again, from its next time after now.",
    ByID, ({ id }, context) => taskRow(context.scope.tasks.setState(context.bot, id, "active"))),
  tool("tasks.delete", "Delete a task; it is gone for good. To stop it for a while, pause it instead.",
    ByID, ({ id }, context) => { context.scope.tasks.remove(context.bot, id); return { id, deleted: true }; }),
];

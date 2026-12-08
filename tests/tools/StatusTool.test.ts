import { describe, expect, test } from "bun:test";
import {
  createStatusTool,
  type StatusController,
  type StatusUpdateRequest,
  type StatusUpdateResult,
} from "../../src/tools/index.ts";

describe("StatusTool", () => {
  test("validates inputs and forwards normalized requests to StatusController", async () => {
    const received: StatusUpdateRequest[] = [];
    const controller: StatusController = {
      setStatus(req): StatusUpdateResult {
        received.push(req);
        return {
          ok: true,
          status: req.status,
          activity_name: req.activityName,
          activity_type: req.activityType,
          cleared: req.clearActivity,
        };
      },
    };

    const tool = createStatusTool({ getController: () => controller });

    const res1 = await tool.execute(
      { status: "idle", activity_name: "your tasks" },
      {} as never,
    );
    expect(res1.ok).toBe(true);
    expect(received[0]).toEqual({
      status: "idle",
      activityName: "your tasks",
      activityType: "playing",
      clearActivity: false,
    });

    const res2 = await tool.execute({ clear_activity: true }, {} as never);
    expect(res2.ok).toBe(true);
    expect(res2.cleared).toBe(true);
  });

  test("rejects empty updates, conflicting clear_activity, and missing controller", async () => {
    const toolWithoutController = createStatusTool({
      getController: () => undefined,
    });

    const empty = await toolWithoutController.execute({}, {} as never);
    expect(empty.ok).toBe(false);

    const conflict = await toolWithoutController.execute(
      { clear_activity: true, activity_name: "music" },
      {} as never,
    );
    expect(conflict.ok).toBe(false);

    const orphanType = await toolWithoutController.execute(
      { activity_type: "watching" },
      {} as never,
    );
    expect(orphanType.ok).toBe(false);

    const unavailable = await toolWithoutController.execute(
      { status: "dnd" },
      {} as never,
    );
    expect(unavailable.ok).toBe(false);
    expect(unavailable.error).toContain("not available");
  });
});

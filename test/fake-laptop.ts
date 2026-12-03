import type { DatabaseSync } from "node:sqlite";
import { listPending, resolveApproval, type Approval } from "../src/approvals/approvals.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { aimOf, type Aim, type LaptopAction, type Step, type Target, type WindowInfo } from "../src/devices/actions.ts";
import type { DeviceId, Devices } from "../src/devices/devices.ts";
import type { Link } from "../src/devices/link.ts";

export const SCREEN = { width: 1280, height: 800 };
/** Not a real JPEG: the server stores and forwards the bytes and never decodes them. */
export const JPEG = Buffer.from("fake jpeg bytes").toString("base64");

export const EDITOR: WindowInfo = { id: "52428807", title: "Notes", class: "Gnome-text-editor", program: "gnome-text-editor" };

/**
 * A paired laptop on the real link, with no HTTP in between. It answers every `locate` with the window `window` gives
 * (the editor by default), and every `act` with a screenshot and that window. It records the actions it was asked to
 * do, every step it was sent, and how many stops. `onAction` runs before it answers. An action `hold` picks is never answered.
 */
export function fakeLaptop(
  link: Link,
  devices: Devices,
  opts: { onAction?: (a: LaptopAction) => void; result?: (a: LaptopAction) => unknown; window?: (aim: Aim) => Target; located?: (aim: Aim) => unknown; hold?: (a: LaptopAction) => boolean } = {},
) {
  const { device, secret } = devices.claim({ code: devices.startPairing(LOCAL_OWNER).code, name: "Work laptop", platform: "Linux" }) as { device: { id: DeviceId }; secret: string };
  const actions: LaptopAction[] = [];
  const steps: Step[] = [];
  let stops = 0;
  /** Actions `hold` kept in flight, answered by `release`. */
  const held: (() => void)[] = [];
  const windowAt = (aim: Aim | undefined): Target => (aim === undefined ? null : (opts.window?.(aim) ?? EDITOR));
  const stream = {
    send(frame: { body: string }) {
      const message = JSON.parse(frame.body) as { type: string; id: string; action: Step };
      if (message.type === "stop") stops += 1;
      if (message.type !== "action") return;
      const step = message.action;
      steps.push(step);
      if (step.type === "act") actions.push(step.action);
      setImmediate(() => {
        if (step.type === "locate") return void link.result(device.id, message.id, { result: opts.located?.(step.aim) ?? { ok: true, target: windowAt(step.aim) } });
        opts.onAction?.(step.action);
        const result = opts.result?.(step.action) ?? { ok: true, screenshot: { mime: "image/jpeg", data: JPEG, ...SCREEN }, target: windowAt(aimOf(step.action)) };
        const answer = () => void link.result(device.id, message.id, { result });
        if (opts.hold?.(step.action)) held.push(answer);
        else answer();
      });
    },
    close() {},
  };
  const open = () => link.open(device.id, { owner: LOCAL_OWNER, secret }, stream, { platform: "Linux", screen: SCREEN });
  open();
  return {
    id: device.id,
    actions,
    steps,
    /** Open the stream again, as the laptop does after a network drop. */
    reconnect: open,
    /** Answer every held action, as if the laptop finished them now. */
    release: () => held.splice(0).forEach((answer) => answer()),
    get stops() {
      return stops;
    },
  };
}

/** Play the owner: answer each approval request as `decide` says, until stopped. */
export function owner(db: DatabaseSync, decide: (a: Approval) => "approved" | "denied" | "wait" = () => "approved") {
  const asked: Approval[] = [];
  const timer = setInterval(() => {
    for (const a of listPending(db, { ownerId: LOCAL_OWNER })) {
      if (asked.some((b) => b.id === a.id)) continue;
      const decision = decide(a);
      if (decision === "wait") continue;
      asked.push(a);
      resolveApproval(db, { ownerId: LOCAL_OWNER, id: a.id, decision });
    }
  }, 2);
  timer.unref(); // a test that fails before stop() must not hold the runner open
  return { asked, stop: () => clearInterval(timer) };
}


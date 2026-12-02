import { createHmac } from "node:crypto";
import type { BotId } from "../bots/bots.ts";
import type { OwnerId } from "../db/owner.ts";
import { signaturesMatch } from "../devices/link-signature.ts";
import { isRecord } from "../providers/types.ts";
import { GITHUB_NAME } from "../triggers/filter.ts";
import { InvalidTrigger, type Trigger, type TriggerId, type Triggers } from "../triggers/triggers.ts";
import { HttpError, parseJson } from "./http.ts";
import { createSignedCallCheck } from "./wake.ts";

export const GITHUB_SIGNATURE_HEADER = "x-hub-signature-256";
const GITHUB_EVENT_HEADER = "x-github-event";
const GITHUB_DELIVERY_HEADER = "x-github-delivery";

/** What GitHub sends in X-Hub-Signature-256: `sha256=` and the hex HMAC-SHA256 of the raw body under the webhook's secret. */
export function githubSignature(secret: string, body: Buffer | string): string {
  return "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
}

export type TriggersDeps = {
  triggers: Pick<Triggers, "list" | "create" | "setEnabled" | "remove" | "credentials" | "receive">;
  now?: () => Date;
};

type Headers = Record<string, string | string[] | undefined>;
const header = (headers: Headers, name: string): string | undefined => (typeof headers[name] === "string" ? headers[name] : undefined);

/** Run a triggers call, turning "you sent something wrong" into a 400 and leaving real bugs alone. */
function asRequest<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof InvalidTrigger) throw new HttpError(400, err.message);
    throw err;
  }
}

/** The calls behind the triggers section of the settings page, and the route outside services call. */
export function createTriggersApi({ triggers, now = () => new Date() }: TriggersDeps) {
  const verifySigned = createSignedCallCheck(now);

  return {
    list: (owner: OwnerId, botId: BotId): { triggers: Trigger[] } => ({ triggers: triggers.list(owner, botId) }),

    /** The secret is in the answer to this call and nowhere else. */
    create(owner: OwnerId, botId: BotId, body: unknown): { trigger: Trigger; secret: string } {
      if (!isRecord(body)) throw new HttpError(400, "send a JSON object");
      const { name, source, prompt, filter, maxRunsPerHour } = body;
      if (typeof name !== "string" || typeof prompt !== "string" || typeof source !== "string") throw new HttpError(400, "name, source and prompt must be text");
      if (maxRunsPerHour !== undefined && typeof maxRunsPerHour !== "number") throw new HttpError(400, "maxRunsPerHour must be a number");
      return asRequest(() => triggers.create(owner, { botId, name, source, prompt, filter, maxRunsPerHour }));
    },

    setEnabled(owner: OwnerId, id: TriggerId, body: unknown): Trigger {
      if (!isRecord(body) || typeof body.enabled !== "boolean") throw new HttpError(400, "send {\"enabled\": true} or {\"enabled\": false}");
      const trigger = triggers.setEnabled(owner, id, body.enabled);
      if (!trigger) throw new HttpError(404, "no such trigger");
      return trigger;
    },

    remove(owner: OwnerId, id: TriggerId): { removed: TriggerId } {
      if (!triggers.remove(owner, id)) throw new HttpError(404, "no such trigger");
      return { removed: id };
    },

    /**
     * An outside service's call. The signature is checked first, by the trigger's source, before the body is read as
     * anything but bytes. A trigger that does not exist gets the same 401 as a wrong signature. Answers `run` (a job was
     * queued), or `filtered` or `paused` (nothing started). Throws 409 for a delivery id seen before and 429 for a trigger
     * over its hourly limit.
     */
    event(id: TriggerId, req: { headers: Headers; path: string; body: Buffer }): "run" | "filtered" | "paused" {
      const found = triggers.credentials(id);
      if (!found) throw new HttpError(401, "bad signature");

      if (found.source === "webhook") verifySigned(found.secret, req.headers, req.path, req.body);
      else {
        const given = header(req.headers, GITHUB_SIGNATURE_HEADER);
        if (given === undefined) throw new HttpError(401, "unsigned request");
        if (!signaturesMatch(given, githubSignature(found.secret, req.body))) throw new HttpError(401, "bad signature");
      }

      const receipt = (() => {
        if (found.source === "webhook") return triggers.receive(id, { source: "webhook", body: req.body.toString("utf8") });
        const type = header(req.headers, GITHUB_EVENT_HEADER);
        const deliveryId = header(req.headers, GITHUB_DELIVERY_HEADER)?.trim();
        if (type === undefined || !GITHUB_NAME.test(type)) throw new HttpError(400, "missing or malformed X-GitHub-Event");
        if (!deliveryId || deliveryId.length > 200) throw new HttpError(400, "missing X-GitHub-Delivery");
        const payload = parseJson(req.body);
        if (!isRecord(payload)) throw new HttpError(400, "the payload must be a JSON object");
        return triggers.receive(id, { source: "github", deliveryId, rawBody: req.body, event: { type, payload } });
      })();

      if (receipt === undefined) throw new HttpError(404, "no such trigger");
      if (receipt === "duplicate") throw new HttpError(409, "this delivery, or this exact body, was already received");
      if (receipt === "limited") throw new HttpError(429, "this trigger reached its limit of runs per hour: the event was dropped");
      return receipt;
    },
  };
}

export type TriggersApi = ReturnType<typeof createTriggersApi>;

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import type { DeviceId, Devices } from "./devices.ts";
import { signedFrame, type Hello, type LinkDirection, type LinkFrame } from "./link-signature.ts";

/** The tool whose pending approvals the kill switch denies. */
export const COMPUTER_TOOL = "computer";

export type ActionId = string & { readonly __brand: "ActionId" };

const REASONS = {
  offline: "this laptop is not connected",
  stopped: "stopped by the owner",
  revoked: "this laptop is not paired",
  failed: "the laptop could not do it",
  aborted: "the action was called off",
  blocked: "your owner does not allow this tool",
} as const;
export type LinkErrorCode = keyof typeof REASONS;

/** Why an action sent to a laptop got no result. */
export class LinkError extends Error {
  code: LinkErrorCode;
  constructor(code: LinkErrorCode, message: string = REASONS[code]) {
    super(message);
    this.code = code;
  }
}

/** What the laptop answered for one action. */
export type ActionOutcome = { result: unknown } | { error: string };

/** A laptop's open stream, as the web layer hands it over. */
export type LinkStream = { send(frame: LinkFrame): void; close(): void };

type Waiting = { id: ActionId; action: unknown; session: SessionState; resolve(result: unknown): void; reject(err: LinkError): void };
type SessionState = { ended: boolean; blocked?: () => boolean };
type Channel = {
  owner: OwnerId;
  /** The key is kept with the stream, so a revoked laptop can still be sent a signed stop. */
  open?: { secret: string; stream: LinkStream; hello: Hello };
  /** How many streams the laptop has opened since Deorbital started. */
  opened: number;
  inFlight?: Waiting;
  queue: Waiting[];
  sessions: Set<SessionState>;
};

export type LinkSession = {
  /** Queue one action and resolve with the laptop's result. Rejects with a `LinkError`. */
  act(action: unknown, opts?: { signal?: AbortSignal }): Promise<unknown>;
  /** Call off this session's actions. Every later `act` is refused as `stopped`. */
  end(): void;
  /** True once `end` or the kill switch ended this session, or the laptop was revoked. */
  readonly ended: boolean;
  /** Changes each time the laptop opens a new stream, so a window id from before a reconnect can be told apart. */
  readonly connection: number;
};

/**
 * The signed link to each paired laptop. Knows nothing of HTTP.
 *
 * - A laptop has at most one open stream, one action in flight on it, and a line of actions waiting behind that one.
 * - Each message either way carries a sequence number kept in SQLite, so numbers never repeat or go back, also
 *   after a restart.
 * - A run reaches a laptop through a session. `stopAll` ends every session of an owner, so the run that holds one
 *   can send nothing more.
 */
export function createLink(db: DatabaseSync, deps: { devices: Pick<Devices, "credentials" | "onRevoke">; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());
  const channels = new Map<DeviceId, Channel>();

  const channelOf = (id: DeviceId, owner: OwnerId): Channel => {
    let channel = channels.get(id);
    if (!channel) channels.set(id, (channel = { owner, opened: 0, queue: [], sessions: new Set() }));
    return channel;
  };

  function send(id: DeviceId, channel: Channel, message: { type: "action"; id: ActionId; action: unknown } | { type: "stop" }): void {
    if (!channel.open) return;
    const { last_seq } = db
      .prepare(
        `INSERT INTO link_sequences (device_id, direction, owner_id, last_seq) VALUES (?, 'to-laptop', ?, 1)
         ON CONFLICT (device_id, direction) DO UPDATE SET last_seq = last_seq + 1 RETURNING last_seq`,
      )
      .get(id, channel.owner) as { last_seq: number };
    const timestamp = String(Math.floor(now().getTime() / 1000));
    channel.open.stream.send(signedFrame(channel.open.secret, id, last_seq, timestamp, JSON.stringify(message)));
  }

  /** Send the next waiting action, refusing as `blocked` each one whose session's rule changed while it waited. */
  function sendNext(id: DeviceId, channel: Channel): void {
    if (channel.inFlight || !channel.open) return;
    let next: Waiting | undefined;
    while ((next = channel.queue.shift()) && next.session.blocked?.()) next.reject(new LinkError("blocked"));
    channel.inFlight = next;
    if (next) send(id, channel, { type: "action", id: next.id, action: next.action });
  }

  /** Reject everything the channel holds. Returns how many actions that was. */
  function rejectAll(channel: Channel, code: LinkErrorCode): number {
    const waiting = [...(channel.inFlight ? [channel.inFlight] : []), ...channel.queue];
    channel.inFlight = undefined;
    channel.queue = [];
    for (const w of waiting) w.reject(new LinkError(code));
    return waiting.length;
  }

  /** Call off some of the channel's actions. The laptop is told to stop if one of them was in flight. */
  function callOff(id: DeviceId, channel: Channel, which: (w: Waiting) => boolean, code: LinkErrorCode): void {
    const called = channel.queue.filter(which);
    channel.queue = channel.queue.filter((w) => !which(w));
    if (channel.inFlight && which(channel.inFlight)) {
      called.push(channel.inFlight);
      channel.inFlight = undefined;
      send(id, channel, { type: "stop" });
    }
    for (const w of called) w.reject(new LinkError(code));
    sendNext(id, channel);
  }

  function endSessions(channel: Channel): void {
    for (const session of channel.sessions) session.ended = true;
    channel.sessions.clear();
  }

  deps.devices.onRevoke((id) => {
    const channel = channels.get(id);
    if (!channel) return;
    channels.delete(id);
    endSessions(channel);
    rejectAll(channel, "revoked");
    send(id, channel, { type: "stop" });
    channel.open?.stream.close();
    channel.open = undefined;
  });

  return {
    /**
     * Take a laptop's sequence number: true when it is above every number taken from that laptop before, and false,
     * with nothing stored, when it is not. The caller has already checked the message's signature.
     */
    accept(id: DeviceId, owner: OwnerId, seq: number): { accepted: true } | { accepted: false; last: number } {
      const direction: LinkDirection = "to-server";
      const stored = db
        .prepare(
          `INSERT INTO link_sequences (device_id, direction, owner_id, last_seq) VALUES (?, ?, ?, ?)
           ON CONFLICT (device_id, direction) DO UPDATE SET last_seq = excluded.last_seq WHERE excluded.last_seq > last_seq
           RETURNING last_seq`,
        )
        .get(id, direction, owner, seq);
      if (stored) return { accepted: true };
      const { last_seq } = db.prepare("SELECT last_seq FROM link_sequences WHERE device_id = ? AND direction = ?").get(id, direction) as { last_seq: number };
      return { accepted: false, last: last_seq };
    },

    /** A laptop's verified stream is open. It replaces the one that laptop had, whose actions are lost with it. */
    open(id: DeviceId, credentials: { owner: OwnerId; secret: string }, stream: LinkStream, hello: Hello): void {
      const channel = channelOf(id, credentials.owner);
      const old = channel.open;
      rejectAll(channel, "offline");
      channel.open = { secret: credentials.secret, stream, hello };
      channel.opened += 1;
      old?.stream.close();
    },

    /** A stream ended. The laptop stops itself when that happens, so its actions are over. */
    closed(id: DeviceId, stream: LinkStream): void {
      const channel = channels.get(id);
      if (channel?.open?.stream !== stream) return;
      channel.open = undefined;
      rejectAll(channel, "offline");
    },

    /** The laptop's answer to the action in flight on it. False, with nothing changed, for any other action. */
    result(id: DeviceId, actionId: string, outcome: ActionOutcome): boolean {
      const channel = channels.get(id);
      const waiting = channel?.inFlight;
      if (!channel || waiting?.id !== actionId) return false;
      channel.inFlight = undefined;
      if ("error" in outcome) waiting.reject(new LinkError("failed", outcome.error));
      else waiting.resolve(outcome.result);
      sendNext(id, channel);
      return true;
    },

    /**
     * A run's handle on one of the owner's laptops. Throws a `LinkError` when the owner has no such active laptop.
     * `blocked` is asked as each of the session's actions leaves the queue for the laptop; true refuses it as `blocked`.
     */
    session(owner: OwnerId, id: DeviceId, opts: { blocked?: () => boolean } = {}): LinkSession {
      if (deps.devices.credentials(id)?.owner !== owner) throw new LinkError("revoked");
      const channel = channelOf(id, owner);
      const session: SessionState = { ended: false, blocked: opts.blocked };
      channel.sessions.add(session);
      return {
        async act(action, { signal } = {}) {
          if (session.ended) throw new LinkError("stopped");
          if (signal?.aborted) throw new LinkError("aborted");
          if (!channel.open) throw new LinkError("offline");
          JSON.stringify(action); // throws here, not once the action holds the laptop's one slot
          const actionId = randomUUID() as ActionId;
          const callOffThis = (): void => callOff(id, channel, (w) => w.id === actionId, "aborted");
          signal?.addEventListener("abort", callOffThis, { once: true });
          try {
            return await new Promise<unknown>((resolve, reject) => {
              channel.queue.push({ id: actionId, action, session, resolve, reject });
              sendNext(id, channel);
            });
          } finally {
            signal?.removeEventListener("abort", callOffThis);
          }
        },
        end() {
          session.ended = true;
          channel.sessions.delete(session);
          callOff(id, channel, (w) => w.session === session, "stopped");
        },
        get ended() {
          return session.ended;
        },
        get connection() {
          return channel.opened;
        },
      };
    },

    /**
     * The kill switch: end every session of the owner, reject every action in flight or waiting as `stopped`, and tell
     * each connected laptop to stop. The streams stay open.
     */
    stopAll(owner: OwnerId): { stoppedActions: number; laptopsTold: number } {
      let stoppedActions = 0;
      let laptopsTold = 0;
      for (const [id, channel] of channels) {
        if (channel.owner !== owner) continue;
        endSessions(channel);
        stoppedActions += rejectAll(channel, "stopped");
        if (!channel.open) continue;
        send(id, channel, { type: "stop" });
        laptopsTold += 1;
      }
      return { stoppedActions, laptopsTold };
    },

    /** What a connected laptop said about itself when its stream opened. Undefined when it is not connected. */
    connection: (id: DeviceId): Hello | undefined => channels.get(id)?.open?.hello,
  };
}

export type Link = ReturnType<typeof createLink>;

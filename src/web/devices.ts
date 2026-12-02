import type { IncomingMessage, ServerResponse } from "node:http";
import { createLimiter, type Limiter } from "../auth/limiter.ts";
import type { OwnerId } from "../db/owner.ts";
import { deviceInput, InvalidDevice, type Device, type DeviceId, type Devices } from "../devices/devices.ts";
import type { Link } from "../devices/link.ts";
import { InvalidSecret, type ComputerSecrets } from "../devices/secrets.ts";
import type { Hello } from "../devices/link-signature.ts";
import { isRecord } from "../providers/types.ts";
import { addressOf, heldBack } from "./auth.ts";
import { HttpError, json, readJson } from "./http.ts";

export type DevicesDeps = {
  devices: Pick<Devices, "list" | "startPairing" | "claim" | "rename" | "revoke">;
  link: Pick<Link, "connection">;
  /** Secrets a bot can type on a laptop. The API takes values and only ever gives back names. */
  secrets: Pick<ComputerSecrets, "names" | "set" | "remove">;
  /** Wrong pairing codes per address. Its own, so a laptop's wrong guesses never slow the owner's sign-in. */
  limiter?: Limiter;
};

function invalidDeviceAs400<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof InvalidDevice) throw new HttpError(400, err.message);
    throw err;
  }
}

/** The calls behind the Devices card, and the route a laptop calls to pair. */
export function createDevicesApi({ devices, link, secrets, limiter = createLimiter() }: DevicesDeps) {
  const found = (device: Device | undefined): Device => {
    if (!device) throw new HttpError(404, "no such laptop");
    return device;
  };

  return {
    /** `connection` is what the laptop said about itself when its stream opened, or null when it is not connected now. */
    list: (owner: OwnerId): { devices: (Device & { connection: Hello | null })[] } => ({
      devices: devices.list(owner).map((d) => ({ ...d, connection: link.connection(d.id) ?? null })),
    }),

    startPairing: (owner: OwnerId): ReturnType<Devices["startPairing"]> => devices.startPairing(owner),

    /**
     * A laptop's call, with no session: body `{"code", "name", "platform"}`. Answers 201 with the device and its key,
     * which is in this answer and nowhere else. Each address is held back after a wrong code, the way sign-in is.
     */
    async claim(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const body = await readJson(req);
      if (!isRecord(body)) throw new HttpError(400, "send a JSON object");
      const { code, name, platform } = body;
      if (typeof code !== "string" || typeof name !== "string" || typeof platform !== "string") {
        throw new HttpError(400, "send the pairing code, and the laptop's name and platform, as text");
      }
      invalidDeviceAs400(() => deviceInput({ name, platform })); // before the address is charged: a bad name is not a guess
      if (heldBack(limiter, req, res)) return;
      const claimed = invalidDeviceAs400(() => devices.claim({ code, name, platform }));
      if (claimed === "invalid") throw new HttpError(401, "wrong or expired pairing code");
      limiter.succeed(addressOf(req));
      json(res, 201, claimed);
    },

    rename(owner: OwnerId, id: DeviceId, body: unknown): Device {
      const name = isRecord(body) ? body.name : undefined;
      if (typeof name !== "string") throw new HttpError(400, "send {\"name\": \"...\"}");
      return found(invalidDeviceAs400(() => devices.rename(owner, id, name)));
    },

    revoke: (owner: OwnerId, id: DeviceId): Device => found(devices.revoke(owner, id)),

    secrets: (owner: OwnerId): { names: string[] } => ({ names: secrets.names(owner) }),

    /** Body `{"name", "value"}`. Replaces a secret of that name. Answers with the names only. */
    setSecret(owner: OwnerId, body: unknown): { names: string[] } {
      if (!isRecord(body) || typeof body.name !== "string" || typeof body.value !== "string") throw new HttpError(400, "send the secret's name and value as text");
      try {
        secrets.set(owner, body.name.trim(), body.value);
      } catch (err) {
        if (err instanceof InvalidSecret) throw new HttpError(400, err.message);
        throw err;
      }
      return { names: secrets.names(owner) };
    },

    removeSecret(owner: OwnerId, name: string): { names: string[] } {
      if (!secrets.remove(owner, name)) throw new HttpError(404, "no such secret");
      return { names: secrets.names(owner) };
    },
  };
}

export type DevicesApi = ReturnType<typeof createDevicesApi>;

import { decodeNodeDecisionPage, type NodeDecisionPage } from "./updates/node-contract.ts";
import type { MutationCallRequest } from "./model/protocol.ts";
import { decodeNodeEvent, decodeNodeResponse } from "./updates/node-contract.ts";
import { verifyNodeChangeIds, type NodeUpdateRequest } from "./updates/node-update.ts";
import { decodeAcceptedWatchChange, decodeDecisionPage, type AcceptedWatchChange, type DecisionPage } from "./updates/accepted-contract.ts";
import type {
  AcceptedTransition,
  UpdateConflictResult,
  CandidateUpdate,
  DerivableUpdateRequest,
  UpdateResponse,
  UpdateResult,
  ObjectDelta,
  ServerDevice,
} from "./updates/types.ts";
import {
  parseSSEStream,
  decodePresenceEvent,
  type PresenceDevice,
  type PresenceEvent,
  type PresenceID,
  type PresenceUpdate, type PresenceMessageBody,
  decodePublishedDeviceKeys,
  type OverstoryError,
  type EventCursor,
  type LocatorResolution,
  type RemoteTreeDescriptor,
  type TreeID,
  type AccountChallenge,
  type PairingOffer,
  type DeviceSession,
  type PublishedDeviceKeys,
  type DeviceSessionChallenge,
} from "./index.ts";
import {
  hashObject,
  type ObjectHash,
  type TreeSnapshot,
} from "./objects.ts";
import {
  WIRE_CONTENT_TYPE,
  decodeUpdateConflictJSON,
  decodeUpdateResponseJSON,
  decodeWireBody,
  encodeCandidateUpdateJSON,
  encodeUpdateRequestJSON,
  encodeWireBody,
  wireEncodingOf,
  type WireEncoding,
} from "./updates/json.ts";
import { updateRequestDigests } from "./updates/intent.ts";
import { CONFIGURATION_PARAMETER, parseTreeReference, treeConfigurationID } from "./config/tree-config.ts";
import { decodeSparseSnapshotBundle } from "./snapshots.ts";
import { hasNodeRoot, verifyNodeBundle } from "./node-graph.ts";
import { verifyTreeSnapshotGraph } from "./updates/json.ts";
import { decodePathReadAnswer, encodePathReadPath, type PathReadRow } from "./path-read.ts";


/** Three missed keepalives. */
const WATCH_IDLE_TIMEOUT_MS = 60_000;

/** The current tree; its `update` is also where a watch resumes. */
export interface CurrentTree {
  tree: RemoteTreeDescriptor;
}

export class ProtocolUpdateConflict extends Error {
  constructor(readonly result: UpdateConflictResult) {
    super("Server could not safely accept the candidate update");
    this.name = "ProtocolUpdateConflict";
  }
}

export class ProtocolUnsupportedOperation extends Error {
  readonly retryable = false;
  constructor(readonly result: OverstoryError) {
    super(result.message);
    this.name = "ProtocolUnsupportedOperation";
  }
}

/**
 * The account descriptor (locators §5) has one shape at every host: `homeHost`
 * always (this host's own origin at the profile's home), `configuration`
 * only at the home host, `placementRoot` only at a placement host. This is
 * the home host's view; `RemotePlacementAccountDescriptor` is a placement host's.
 */
export interface RemoteAccountDescriptor {
  id: string;
  /** Optional host-specific presentation hint; never account identity. */
  handle?: string;
  profileTree: string | null;
  profileURL: string | null;
  /** The origin of the profile's home host: this host, here. */
  homeHost: string;
  community: RemoteTreeDescriptor;
  configuration: RemoteTreeDescriptor;
  writableProfiles: RemoteTreeDescriptor[];
  device?: { id: string; label: string };
}

/**
 * A profile's placement root on a placement host (accounts §1.3): the
 * ordinary tree the claim declares where the host allocates the account, as
 * the parent of the person's trees there.
 */
export interface RemotePlacementRoot {
  id: TreeID;
  /** The canonical path the host mounts it at (overstoryd: `/~handle`). */
  path: string;
  /** Its descriptor once its first snapshot activated it; null until then. */
  tree: RemoteTreeDescriptor | null;
}

/**
 * The account descriptor a placement host returns (accounts §1.3). It has no
 * `configuration`: the profile's configuration lives only at `homeHost`.
 */
export interface RemotePlacementAccountDescriptor extends Omit<RemoteAccountDescriptor, "configuration"> {
  placementRoot: RemotePlacementRoot;
}

/** `/.overstory/account`. Like the tree and directory lists it carries no
 * observation cursor: a cursor spanning the whole host resumes no watch. */
export interface RemoteAccountSnapshot {
  account: RemoteAccountDescriptor;
}

export interface RemotePlacementAccountSnapshot {
  account: RemotePlacementAccountDescriptor;
}

/** `GET /.overstory/trees` (locators §5). */
export interface RemoteTreeList { trees: RemoteTreeDescriptor[] }
/** `GET /.overstory/account/directory` (locators §5). */
export interface RemotePeopleList { people: RemoteDirectoryEntry[] }

/** Whether an account descriptor is a placement host's. */
export function isPlacementAccountDescriptor(
  account: RemoteAccountDescriptor | RemotePlacementAccountDescriptor,
): account is RemotePlacementAccountDescriptor {
  return Object.hasOwn(account, "placementRoot");
}

export interface AccountClaimResult {
  account: RemoteAccountDescriptor;
  configuration: RemoteTreeDescriptor;
}

/** A claim's body: the host reads the account, profile and configuration from the signed challenge (accounts §1.2). */
export interface ExistingProfileAccountRequest {
  challenge: AccountChallenge;
  publicKey: string;
  signature: string;
  inviteCode?: string;
  device: DeviceEnrollment;
  /** The configuration tree's activation element: its complete first snapshot (accounts §1.2). */
  configuration: CandidateUpdate;
}

/**
 * The activation element of a tree's first snapshot: snapshot semantics
 * (`trace: null`), no resolutions, every object complete and no deltas. A
 * claim carries its configuration in this shape, and `declareTree` sends it.
 */
export function activationElement(snapshot: TreeSnapshot, change: string = crypto.randomUUID(), at: string = new Date().toISOString()): CandidateUpdate {
  // `at` defaults to now, which is no earlier than the times the snapshot was stamped with.
  return {
    change,
    at,
    trace: null,
    candidate: snapshot.root,
    resolves: [],
    objects: [...snapshot.objects].map(([hash, bytes]) => ({ hash, bytes })),
    deltas: [],
  };
}

/** A device a claim or pairing adds: its DeviceID, label and public `key`. */
export interface DeviceEnrollment { id: string; label: string; key: string }

export interface PairingClaimResult {
  device: ServerDevice;
  confirmationCode: string;
}

export interface RemoteDirectoryEntry {
  profile: TreeID;
  kind: "person" | "group" | "unknown";
  handle?: string;
  locator?: string;
  displayName?: string;
  description?: string;
  avatar?: { tree: TreeID; path: string; hash: ObjectHash };
  sources: Array<"community" | `group:${TreeID}` | "access">;
  /** The domain the host serves the person's trees at (locators §5.1). */
  domain?: string;
}

/**
 * One decoded frame of a tree watch. `tree.update` carries one verified
 * transition, its cursor from the SSE `id`; the tree's new descriptor is the
 * client's own with the frame's `access` and `canonical` and the transition's
 * update (tree operations §1.1.3).
 */
export type WatchEvent =
  | {
    kind: "tree.update";
    cursor: EventCursor;
    tree: TreeID;
    access: "read" | "write";
    canonical: RemoteTreeDescriptor["canonical"];
    transition: AcceptedTransition;
  }
  | { kind: "resync-required"; tree: TreeID; reason: string };

/**
 * An HTTP failure. `code`, `retryable` and `details` come from the host's
 * error envelope when it sent one; classify by them, never by the message.
 */
export class ProtocolHTTPError extends Error {
  readonly code?: string;
  readonly retryable?: boolean;
  readonly details?: Record<string, unknown>;

  constructor(readonly status: number, message: string, envelope: Partial<OverstoryError> = {}) {
    super(message);
    this.name = "ProtocolHTTPError";
    if (typeof envelope.error === "string") this.code = envelope.error;
    if (typeof envelope.retryable === "boolean") this.retryable = envelope.retryable;
    if (envelope.details && typeof envelope.details === "object") this.details = envelope.details as Record<string, unknown>;
  }
}

/** The error a non-2xx response stands for, from its body text. */
function httpError(response: Response, body: string): ProtocolHTTPError {
  let envelope: Partial<OverstoryError> = {};
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed && typeof parsed === "object") envelope = parsed as Partial<OverstoryError>;
  } catch {}
  // A response without the envelope (a proxy's page) is retryable exactly
  // when the status is a server's failure, as the Swift client reads it.
  return new ProtocolHTTPError(
    response.status,
    `${response.url}: ${envelope.error ?? response.status} ${envelope.message ?? (body || response.statusText)}`,
    { ...envelope, retryable: typeof envelope.retryable === "boolean" ? envelope.retryable : response.status >= 500 },
  );
}

/** A host answered an object request with bytes that do not hash to the object. */
export class ProtocolObjectHashMismatch extends Error {
  constructor(readonly tree: string, readonly hash: string) {
    super(`The host answered ${hash} in ${tree} with other bytes`);
    this.name = "ProtocolObjectHashMismatch";
  }
}

export class ProtocolTransportError extends TypeError {
  override readonly cause: unknown;

  constructor(message: string, cause: unknown) {
    super(message);
    this.name = "ProtocolTransportError";
    this.cause = cause;
  }
}

let clientName: string | undefined;

/** The name and version every ProtocolClient sends as `Overstory-Client`, e.g. `story-sync/0.1.8`, so a host can tell which client each device runs. */
export function setProtocolClientName(name: string | undefined): void {
  clientName = name;
}

export class ProtocolClient {
  private readonly timeoutMs: number;
  private readonly watchIdleTimeoutMs: number;
  private readonly redirect: RequestRedirect | undefined;
  /** How requests that carry objects travel unless a call says otherwise (tree operations §4.4). */
  readonly encoding: WireEncoding;

  constructor(
    readonly origin: string,
    private accountToken?: string,
    /** `redirect: "error"` keeps a host reading another host from following it elsewhere. */
    options: { timeoutMs?: number; watchIdleTimeoutMs?: number; encoding?: WireEncoding; redirect?: RequestRedirect } = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.redirect = options.redirect;
    this.watchIdleTimeoutMs = options.watchIdleTimeoutMs ?? WATCH_IDLE_TIMEOUT_MS;
    this.encoding = options.encoding ?? "cbor";
  }

  private headers(json = false): HeadersInit {
    return {
      ...(json ? { "content-type": "application/json" } : {}),
      ...(this.accountToken ? { authorization: `Bearer ${this.accountToken}` } : {}),
    };
  }

  private async checked(response: Response): Promise<Response> {
    if (response.ok) return response;
    throw httpError(response, await response.text());
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    try {
      const headers = new Headers(init.headers);
      if (clientName) headers.set("overstory-client", clientName);
      return await fetch(`${this.origin}${path}`, {
        ...(this.redirect ? { redirect: this.redirect } : {}),
        ...init,
        headers,
        signal: init.signal ?? AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new ProtocolTransportError(`Could not reach the Overstory host at ${this.origin}`, error);
    }
  }

  /** The account at its home host. A placement host's descriptor is refused: read it with `placementAccount()`. */
  async account(): Promise<RemoteAccountSnapshot> {
    const snapshot = await this.anyAccount();
    if (isPlacementAccountDescriptor(snapshot.account)) {
      throw new Error(`${this.origin} is a placement host for this profile; its home host is ${snapshot.account.homeHost}`);
    }
    return snapshot as RemoteAccountSnapshot;
  }

  /** The account at a placement host (accounts §1.3). */
  async placementAccount(): Promise<RemotePlacementAccountSnapshot> {
    const snapshot = await this.anyAccount();
    if (!isPlacementAccountDescriptor(snapshot.account)) throw new Error(`${this.origin} is this profile's home host, not a placement host`);
    return snapshot as RemotePlacementAccountSnapshot;
  }

  /** The account descriptor as the host sent it, home or placement. */
  async anyAccount(): Promise<RemoteAccountSnapshot | RemotePlacementAccountSnapshot> {
    const response = await this.checked(await this.request("/.overstory/account", { headers: this.headers() }));
    const snapshot = await response.json() as RemoteAccountSnapshot | RemotePlacementAccountSnapshot;
    const { account } = snapshot;
    account.community = normalizeDescriptor(account.community);
    account.writableProfiles = account.writableProfiles.map(normalizeDescriptor);
    if ("configuration" in account) account.configuration = normalizeDescriptor(account.configuration);
    else if (account.placementRoot.tree) account.placementRoot.tree = normalizeDescriptor(account.placementRoot.tree);
    return snapshot;
  }

  async createPairing(): Promise<PairingOffer> {
    const response = await this.checked(await this.request("/.overstory/pairings", {
      method: "POST",
      headers: this.headers(true),
      body: "{}",
    }));
    return response.json();
  }

  /** Claim a pairing by its code; the host finds the pairing by the code's digest (accounts §4). */
  async claimPairing(code: string, device: DeviceEnrollment): Promise<PairingClaimResult> {
    const response = await this.checked(await this.request("/.overstory/pairings/claim", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device }),
    }));
    return response.json();
  }

  /** A challenge to join this host's community: `profile` (the profile's
   * locator at its home host) makes it a placement's, else a claim's
   * (accounts §1.2, federation §3). The host derives the configuration TreeID. */
  async createAccountChallenge(input: {
    account?: string;
    profileTree: TreeID;
    inviteCode?: string;
    profile?: string;
  }): Promise<AccountChallenge> {
    const response = await this.checked(await this.request("/.overstory/challenges", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ purpose: input.profile === undefined ? "account" : "placement", ...input }),
    }));
    return response.json();
  }

  async joinAccount(input: ExistingProfileAccountRequest, options: { encoding?: WireEncoding } = {}): Promise<AccountClaimResult> {
    const encoding = options.encoding ?? this.encoding;
    const response = await this.checked(await this.request("/.overstory/accounts", {
      method: "PUT",
      headers: { "content-type": WIRE_CONTENT_TYPE[encoding] },
      body: encodeWireBody({
        challenge: input.challenge,
        publicKey: input.publicKey,
        signature: input.signature,
        ...(input.inviteCode ? { inviteCode: input.inviteCode } : {}),
        device: input.device,
        configuration: encodeCandidateUpdateJSON(input.configuration, encoding),
      }, encoding) as Uint8Array<ArrayBuffer>,
    }));
    return response.json();
  }

  /** Accept an invitation with a profile homed at another host: this host places it (federation §3). */
  async acceptInvitationAsPlacement(input: {
    inviteCode: string;
    challenge: AccountChallenge;
    publicKey: string;
    signature: string;
  }): Promise<RemotePlacementAccountDescriptor> {
    const response = await this.checked(await this.request("/.overstory/accounts", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge: input.challenge, publicKey: input.publicKey, signature: input.signature, inviteCode: input.inviteCode }),
    }));
    return ((await response.json()) as { account: RemotePlacementAccountDescriptor }).account;
  }

  /** A profile's key devices, as its home host publishes them for placement hosts (accounts §5.4). */
  async publishedDeviceKeys(profileTree: TreeID): Promise<PublishedDeviceKeys> {
    const response = await this.checked(await this.request(`/.overstory/peer/profiles/${encodeURIComponent(profileTree)}/device-keys`, {}));
    return decodePublishedDeviceKeys(await response.json(), profileTree);
  }

  async createDeviceSessionChallenge(input: { profileTree?: TreeID; device: string; homeHost?: string }): Promise<DeviceSessionChallenge> {
    const response = await this.checked(await this.request("/.overstory/challenges", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ purpose: "session", ...input }),
    }));
    return response.json();
  }

  /** Exchange a signed challenge for a session token at this host. */
  async openDeviceSession(challenge: DeviceSessionChallenge, signature: string): Promise<DeviceSession> {
    const response = await this.checked(await this.request("/.overstory/device-sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge, signature }),
    }));
    return response.json();
  }

  async list(): Promise<RemoteTreeList> {
    return (await this.listWithFormat()).listing;
  }

  async listWithFormat() {
    const response = await this.checked(await this.request("/.overstory/trees", { headers: this.headers() }));
    const value = await response.json() as RemoteTreeList;
    if (!Array.isArray(value?.trees)) throw new Error("Tree list has no trees");
    const nodeRoots = value.trees.some(tree => "flags" in tree);
    if (nodeRoots && value.trees.some(tree => !("flags" in tree))) throw new Error("Mixed tree descriptor formats");
    value.trees = value.trees.map(normalizeDescriptor);
    return { listing: value, nodeRoots };
  }

  async directory(): Promise<RemotePeopleList> {
    const response = await this.checked(await this.request("/.overstory/account/directory", { headers: this.headers() }));
    const value = await response.json() as RemotePeopleList;
    if (!Array.isArray(value?.people)) throw new Error("Directory has no people");
    return value;
  }

  /** The tree resource itself: its current descriptor and the cursor to watch after. */
  async descriptor(tree: string): Promise<CurrentTree> {
    const { enclosingTree } = await this.resolution(`/@@${encodeURIComponent(tree)}`);
    if (enclosingTree.id !== tree) throw new Error("Tree descriptor does not match its tree");
    return { tree: enclosingTree };
  }

  async nodeConflicts(tree: string, commitId: string, root: string, options: { after?: string; conflict?: string } = {}): Promise<NodeDecisionPage> {
    if (options.after !== undefined && options.conflict !== undefined) throw new Error("Conflicting inspection options");
    const query = new URLSearchParams({ commitId, ...options });
    const response = await this.checked(await this.request(`/.overstory/trees/${encodeURIComponent(tree)}/conflicts?${query}`, { headers: this.headers() }));
    return decodeNodeDecisionPage(await response.json(), tree, commitId, root);
  }

  async conflicts(tree: string, update: string, root: string, options: { after?: string; conflict?: string } = {}): Promise<DecisionPage> {
    if (options.after !== undefined && options.conflict !== undefined) throw new Error("Conflicting inspection options");
    const query = new URLSearchParams({ update, ...options });
    const response = await this.checked(await this.request(`/.overstory/trees/${encodeURIComponent(tree)}/conflicts?${query}`, { headers: this.headers() }));
    return decodeDecisionPage(await response.json(), { tree, update, root });
  }

  async snapshot(tree: string, root: string): Promise<TreeSnapshot> {
    const objects = decodeSparseSnapshotBundle(await this.snapshotBytes(tree, root));
    return hasNodeRoot(root, objects) ? verifyNodeBundle(root, objects) : verifyTreeSnapshotGraph({ root, objects });
  }

  private async snapshotBytes(tree: string, root: string): Promise<Uint8Array> {
    if (!/^sha256:[a-f0-9]{64}$/.test(root)) throw new Error("Snapshot root hash is invalid");
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const expectProgress = () => {
      if (timeout) clearTimeout(timeout);
      timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    };
    expectProgress();
    try {
      const response = await this.checked(await this.request(
        `/@@${encodeURIComponent(tree)}~${root.slice(7)}`,
        {
          headers: { ...this.headers(), accept: "application/vnd.overstory.snapshot+cbor" },
          signal: controller.signal,
        },
      ));
      if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/vnd.overstory.snapshot+cbor") {
        throw new Error("Snapshot response is not application/vnd.overstory.snapshot+cbor");
      }
      if (!response.body) throw new Error("Snapshot response has no body");
      const chunks: Uint8Array[] = [];
      let length = 0;
      const reader = response.body.getReader();
      while (true) {
        expectProgress();
        const chunk = await reader.read();
        if (chunk.done) break;
        chunks.push(chunk.value);
        length += chunk.value.byteLength;
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes;
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ProtocolTransportError(`Snapshot transfer from ${this.origin} stopped making progress`, error);
      }
      throw error;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  /**
   * A path read (tree operations §1.2.4): the directories from `root` down to
   * `path` and the objects of the entries it names, checked against the walk.
   */
  async pathRead(tree: string, root: string, path: string): Promise<Map<ObjectHash, Uint8Array>> {
    return (await this.pathReadAnswer(tree, root, path)).objects;
  }

  /** A path read's objects, and the row it names, if any, as the host answers it (unproved). */
  async pathReadAnswer(tree: string, root: string, path: string): Promise<{ objects: Map<ObjectHash, Uint8Array>; rows: PathReadRow[] | null }> {
    if (!/^sha256:[a-f0-9]{64}$/.test(root)) throw new Error("Snapshot root hash is invalid");
    const response = await this.checked(await this.request(
      `/@@${encodeURIComponent(tree)}~${root.slice(7)}${encodePathReadPath(path)}`,
      { headers: { ...this.headers(), accept: "application/vnd.overstory.path+cbor" } },
    ));
    if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/vnd.overstory.path+cbor") {
      throw new Error("Unexpected path read content type");
    }
    return decodePathReadAnswer(root, path, new Uint8Array(await response.arrayBuffer()));
  }

  private async resolution(path: string): Promise<LocatorResolution & { enclosingTree: RemoteTreeDescriptor }> {
    const accept = "application/vnd.overstory.resolution+json";
    const response = await this.checked(await this.request(path, { headers: { ...this.headers(), accept } }));
    if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== accept) {
      throw new Error("Unexpected resolution content type");
    }
    const value = await response.json() as LocatorResolution & { enclosingTree: RemoteTreeDescriptor };
    const tree = normalizeDescriptor(value.enclosingTree);
    value.enclosingTree = tree;
    if (!tree?.id || tree.id !== value.ref?.tree || typeof tree.root !== "string" || !tree.update || typeof tree.conflicted !== "boolean") {
      throw new Error("Malformed locator resolution");
    }
    return value;
  }

  async resolve(path: string): Promise<LocatorResolution> {
    return this.resolution(encodedCanonicalPath(path) || "/");
  }

  /**
   * The configuration of the tree whose canonical root is `path`
   * (`/~joe/todos;overstory-config`). Hosts answer only the tree's
   * administrators; anyone else gets the 404 of an unreadable tree.
   */
  async resolveConfiguration(path: string): Promise<LocatorResolution> {
    return this.resolution(`${encodedCanonicalPath(path) || "/"};overstory-config`);
  }

  /** Submit logical node values as CBOR so byte strings and page tags stay intact. */
  /** Invoke a declaration at its live public address, even when embedded elsewhere. */
  async invokeMutation({ handle, mutationID, input }: MutationCallRequest) {
    const { tree, path, name, version } = handle;
    const parts = path === "/" ? [] : path.split("/").slice(1);
    if (!path.startsWith("/") || parts.some(part => !part || part === "." || part === ".." || /[\\\0]/.test(part))) {
      throw new Error("Invalid mutation source");
    }
    if (parts.at(-1) === "schema.beetle") parts.pop();
    const suffix = parts.map(part => "/" + encodeURIComponent(part)).join("");
    const response = await this.checked(await this.request(`/@@${encodeURIComponent(tree)}${suffix}?mutation=${encodeURIComponent(name)}`, {
      method: "POST", redirect: "error", headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({ version, mutationID, input }),
    }));
    const receipt = await response.json() as {
      mutationID: string; requestDigest: string; rows: { table: string; key: string; deleted?: true }[];
      affected?: { tree: string; commitId: string };
    };
    if (receipt.mutationID !== mutationID || !/^sha256:[a-f0-9]{64}$/.test(receipt.requestDigest) ||
        !Array.isArray(receipt.rows) || (receipt.affected && (receipt.affected.tree !== tree || !receipt.affected.commitId))) {
      throw new Error("Invalid mutation response");
    }
    return receipt;
  }

  async submitNodeUpdates(tree: string, request: NodeUpdateRequest, options: { objects?: "none" } = {}) {
    const reference = parseTreeReference(tree);
    const id = reference.configuration ? treeConfigurationID(reference.tree) : tree;
    verifyNodeChangeIds(id, request);
    const response = await this.request(`/@@${tree}${options.objects === "none" ? "?objects=none" : ""}`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": WIRE_CONTENT_TYPE.cbor, accept: WIRE_CONTENT_TYPE.cbor },
      body: encodeWireBody(request, "cbor") as Uint8Array<ArrayBuffer>,
    });
    if (!response.ok) throw httpError(response, await response.text());
    const encoding = wireEncodingOf(response.headers.get("content-type"));
    return decodeNodeResponse(id, request, decodeWireBody(new Uint8Array(await response.arrayBuffer()), encoding), encoding);
  }

  /**
   * Submit a complete candidate against the accepted update it was derived
   * from. A null base activates a reserved tree with its initial snapshot; the
   * response then carries the first accepted update.
   */
  async submitUpdate(
    tree: string,
    base: string | null,
    snapshot: TreeSnapshot,
    /** `at` must be no earlier than the times `snapshot` was stamped with; now when omitted. */
    options: { change?: string; at?: string; deltas?: ObjectDelta[]; ifCurrent?: string; resolves?: CandidateUpdate["resolves"] } = {},
  ): Promise<UpdateResult> {
    const update: CandidateUpdate = {
      ...activationElement(snapshot, options.change, options.at),
      resolves: options.resolves ?? [],
      ...(options.ifCurrent !== undefined ? { ifCurrent: options.ifCurrent } : {}),
      deltas: options.deltas ?? [],
    };
    return (await this.submitUpdates(tree, { base, updates: [update] })).results[0]!;
  }

  /**
   * Declare a tree: the first snapshot of its configuration, addressed as
   * `tr_x;overstory-config`. The tree stays awaiting initialization until an
   * administrator submits its own first snapshot with a null base.
   */
  async declareTree(tree: string, configuration: TreeSnapshot, options: { change?: string } = {}): Promise<UpdateResult> {
    return this.submitUpdate(`${tree};${CONFIGURATION_PARAMETER}`, null, configuration, options);
  }

  /** A tree's accepted configuration, which only its administrators may read. */
  async treeConfiguration(tree: string): Promise<{ tree: CurrentTree["tree"]; snapshot: TreeSnapshot }> {
    const id = treeConfigurationID(tree);
    const current = await this.descriptor(id);
    return { tree: current.tree, snapshot: await this.snapshot(id, current.tree.root) };
  }

  /**
   * Submit one append-only string of candidate generations against a
   * confirmed watchpoint. `encoding` chooses how the request and its success
   * response travel; either carries the same request and digests.
   */
  async submitUpdates(tree: string, request: DerivableUpdateRequest, options: { encoding?: WireEncoding } = {}): Promise<UpdateResponse> {
    const encoding = options.encoding ?? this.encoding;
    // A `tr_x;overstory-config` reference is answered under the configuration's TreeID.
    const reference = /^tr_[a-z2-7]+;overstory-config$/.test(tree) ? parseTreeReference(tree) : null;
    const expected = updateRequestDigests(reference ? treeConfigurationID(reference.tree) : tree, request);
    const target = reference ? `${reference.tree};${CONFIGURATION_PARAMETER}` : tree;
    const response = await this.request(`/@@${encodeURIComponent(target)}`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": WIRE_CONTENT_TYPE[encoding], accept: WIRE_CONTENT_TYPE[encoding] },
      body: encodeWireBody(encodeUpdateRequestJSON(request, encoding), encoding) as Uint8Array<ArrayBuffer>,
    });
    if (!response.ok) {
      const body = await response.text();
      const error = httpError(response, body);
      if (error.status === 422 && error.code === "unsupported-operation" && error.retryable === false) {
        throw new ProtocolUnsupportedOperation(JSON.parse(body) as OverstoryError);
      }
      if (error.status === 409 && error.code === "conflict") {
        let conflict: UpdateConflictResult;
        // A conflict without the update details (a boundary conflict among them)
        // is still a refusal: it keeps its code rather than failing to decode.
        try { conflict = decodeUpdateConflictJSON(JSON.parse(body)); } catch { throw error; }
        if (conflict.details.failedIndex >= expected.length
          || conflict.details.completed.some((item, index) => item.requestDigest !== expected[index])) {
          throw new Error("Server conflict update-string identity mismatch");
        }
        throw new ProtocolUpdateConflict(conflict);
      }
      // Any other refusal keeps its code.
      throw error;
    }
    // Error envelopes are JSON on every route; a success answers in the encoding its Content-Type names.
    const answered = wireEncodingOf(response.headers.get("content-type"));
    const result = decodeUpdateResponseJSON(decodeWireBody(new Uint8Array(await response.arrayBuffer()), answered), answered);
    if (result.results.length !== expected.length
      || result.results.some((item, index) => item.requestDigest !== expected[index])) {
      throw new Error("Server response update-string identity mismatch");
    }
    return result;
  }

  /**
   * Follow one tree's accepted transitions strictly after `after`. The stream
   * ends when the server closes it or sends `resync-required`; the caller
   * reconnects with a fresh cursor. `onOpen` runs once the host has accepted
   * the stream.
   */
  async *watch(tree: TreeID, after: EventCursor | null, options: { signal?: AbortSignal; onOpen?: () => void; objects?: "none" } = {}): AsyncGenerator<WatchEvent> {
    yield* this.watchStream(tree, after, options, (id, body) => this.watchEvents(id, body, after, options.objects === "none"));
  }

  async *watchNodes(tree: TreeID, after: EventCursor | null, options: { signal?: AbortSignal; onOpen?: () => void; objects?: "none" } = {}) {
    yield* this.watchStream(tree, after, options, async function* (tree, body) {
      let expected = after;
      for await (const frame of parseSSEStream(body)) {
        if (!frame.data) continue;
        const raw = JSON.parse(frame.data);
        if (frame.event === "resync-required" && typeof raw?.reason === "string") {
          yield { kind: "resync-required" as const, reason: raw.reason as string };
          return;
        }
        if (frame.event !== "tree.update" || !frame.id) throw new Error("Invalid node frame");
        const event = decodeNodeEvent(tree, frame.id, raw);
        const basis = event.from ?? event.commit.previous;
        if (expected !== null && basis?.commitId !== expected) throw new Error("Incorrect node watch basis");
        expected = frame.id;
        yield { kind: "tree.update" as const, ...event };
      }
    });
  }

  private async *watchStream<T>(tree: TreeID, after: EventCursor | null,
    options: { signal?: AbortSignal; onOpen?: () => void; objects?: "none" },
    decode: (tree: TreeID, body: ReadableStream<Uint8Array>) => AsyncGenerator<T>): AsyncGenerator<T> {
    const parameters = new URLSearchParams();
    if (after) parameters.set("after", after);
    // Frames without their objects (§1.1.3): the caller refetches only what it holds.
    if (options.objects === "none") parameters.set("objects", "none");
    const query = parameters.size ? `?${parameters}` : "";
    // The host comments at least every 20 s; a longer silence is a dead
    // connection (a half-open socket, a proxy that dropped it), not an idle tree.
    const idle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expectBytes = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => idle.abort(), this.watchIdleTimeoutMs);
      (timer as { unref?: () => void }).unref?.();
    };
    expectBytes();
    try {
      const response = await this.checked(await this.request(`/@@${encodeURIComponent(tree)}${query}`, {
        headers: { ...this.headers(), accept: "text/event-stream" },
        signal: options.signal ? AbortSignal.any([options.signal, idle.signal]) : idle.signal,
      }));
      if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/event-stream") {
        await response.body?.cancel();
        throw new Error("Unexpected watch content type");
      }
      if (!response.body) throw new Error("Watch response has no body");
      options.onOpen?.();
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) { expectBytes(); controller.enqueue(chunk); },
      }));
      yield* decode(tree, body);
    } catch (error) {
      if (idle.signal.aborted && !options.signal?.aborted) {
        throw new ProtocolTransportError(`Watch from ${this.origin} went silent`, error);
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async *watchEvents(tree: TreeID, body: ReadableStream<Uint8Array>, after: string | null, sparse: boolean): AsyncGenerator<WatchEvent> {
    for await (const frame of parseSSEStream(body)) {
      if (!frame.data) continue;
      if (frame.event === "tree.update") {
        if (!frame.id) throw new Error("Malformed Overstory watch event: no cursor");
        let change: AcceptedWatchChange<NonNullable<RemoteTreeDescriptor["canonical"]>>;
        try {
          const raw = JSON.parse(frame.data);
          if (sparse && raw?.commit) {
            const event = decodeNodeEvent(tree, frame.id, raw);
            const { commit, from, canonical: location } = event;
            if (event.supply.length || (after !== null && (from ?? commit.previous)?.commitId !== after)) {
              throw new Error("Invalid sparse watch basis or payload");
            }
            const link = (ref: { commitId: string; root: string }) => ({ update: ref.commitId, root: ref.root });
            yield { kind: "tree.update", cursor: frame.id, tree, access: event.access,
              canonical: location && { path: location.path, parentTree: location.parentTree,
                endpoint: location.origin + "/@@" + encodeURIComponent(tree), ...(location.url ? { url: location.url } : {}) },
              transition: { objects: [], deltas: [], requestDigest: event.changeId, from: from && link(from),
                update: { id: commit.commitId, tree, root: commit.root, previous: commit.previous && link(commit.previous),
                  acceptedAt: commit.acceptedAt, conflicted: commit.conflicted, subject: commit.submittedBy } } };
            after = frame.id;
            continue;
          }
          change = decodeAcceptedWatchChange(raw, tree);
        }
        catch (error) { throw new Error(`Malformed Overstory watch event: ${error instanceof Error ? error.message : String(error)}`); }
        yield { kind: "tree.update", cursor: frame.id, tree, access: change.access, canonical: change.canonical, transition: change.transition };
      } else if (frame.event === "resync-required") {
        const reason = (JSON.parse(frame.data) as { reason?: unknown } | null)?.reason;
        if (typeof reason !== "string") throw new Error("Malformed Overstory watch event: resync without a reason");
        yield { kind: "resync-required", tree, reason };
        return;
      } else {
        throw new Error("Malformed Overstory watch event: unsupported kind");
      }
    }
  }

  /**
   * Join a tree's presence (spec 12): the roster, then peers' changes,
   * cursors and departures. Being subscribed is being present; the stream
   * starts over on reconnect. `agent` opens an agent's stream under the
   * caller's profile; `visible: false` watches without being listed; `device`
   * says what this client runs on.
   */
  async *presence(tree: TreeID, options: { visible?: boolean; agent?: string; device?: PresenceDevice; runner?: string; signal?: AbortSignal; onOpen?: () => void } = {}): AsyncGenerator<PresenceEvent> {
    const query = new URLSearchParams();
    if (options.visible === false) query.set("visible", "false");
    if (options.agent !== undefined) query.set("agent", options.agent);
    if (options.runner !== undefined) query.set("runner", options.runner);
    if (options.device !== undefined) query.set("device", options.device);
    const search = query.size ? `?${query}` : "";
    const idle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expectBytes = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => idle.abort(), this.watchIdleTimeoutMs);
      (timer as { unref?: () => void }).unref?.();
    };
    expectBytes();
    try {
      const response = await this.checked(await this.request(`/.overstory/trees/${encodeURIComponent(tree)}/presence${search}`, {
        headers: { ...this.headers(), accept: "text/event-stream" },
        signal: options.signal ? AbortSignal.any([options.signal, idle.signal]) : idle.signal,
      }));
      if (!response.body) throw new Error("Presence response has no body");
      options.onOpen?.();
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) { expectBytes(); controller.enqueue(chunk); },
      }));
      for await (const frame of parseSSEStream(body)) {
        if (!frame.data) continue;
        try { yield decodePresenceEvent(frame.event, JSON.parse(frame.data)); }
        catch (error) { throw new Error(`Malformed Overstory presence event: ${error instanceof Error ? error.message : String(error)}`); }
      }
    } catch (error) {
      if (idle.signal.aborted && !options.signal?.aborted) {
        throw new ProtocolTransportError(`Presence from ${this.origin} went silent`, error);
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Change this stream's page, selection or (an agent's) status. */
  async updatePresence(tree: TreeID, id: PresenceID, update: PresenceUpdate): Promise<void> {
    await this.checked(await this.request(
      `/.overstory/trees/${encodeURIComponent(tree)}/presence/${encodeURIComponent(id)}`,
      { method: "POST", headers: this.headers(true), body: JSON.stringify(update) },
    ));
  }

  /** Send `body` from this stream (`from`) to another of the caller's own streams (spec 12 §6). */
  async sendPresenceMessage(tree: TreeID, from: PresenceID, to: PresenceID, body: PresenceMessageBody): Promise<void> {
    await this.checked(await this.request(
      `/.overstory/trees/${encodeURIComponent(tree)}/presence/${encodeURIComponent(from)}/messages`,
      { method: "POST", headers: this.headers(true), body: JSON.stringify({ to, body }) },
    ));
  }

  async object(tree: TreeID, hash: string): Promise<Uint8Array> {
    const response = await this.checked(await this.request(`/.overstory/trees/${encodeURIComponent(tree)}/objects/${hash}`, {
      headers: this.headers(),
    }));
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (hashObject(bytes) !== hash) throw new ProtocolObjectHashMismatch(tree, hash);
    return bytes;
  }

}

/** A canonical path as URL segments, each encoded once; `/` is empty. */
function encodedCanonicalPath(path: string): string {
  return path === "/" ? "" : `/${path.split("/").filter(Boolean).map(encodeURIComponent).join("/")}`;
}


// The existing placement model still stores a derived endpoint.
function normalizeDescriptor(tree: RemoteTreeDescriptor): RemoteTreeDescriptor {
  if (!tree || !("flags" in tree)) return tree;
  const { flags, canonical, root, id, access, conflicted } = tree;
  if (!Array.isArray(flags) || (flags.length !== 0 && (flags.length !== 1 || flags[0] !== "configuration")) ||
      !("commitId" in tree) || typeof tree.commitId !== "string" || !tree.commitId ||
      Object.hasOwn(tree, "kind") || Object.hasOwn(tree, "update") || typeof conflicted !== "boolean" ||
      typeof id !== "string" || !id || (access !== "read" && access !== "write") || !/^sha256:[a-f0-9]{64}$/.test(root)) {
    throw new Error("Malformed node descriptor");
  }
  let location: RemoteTreeDescriptor["canonical"] = null;
  if (canonical !== null) {
    if (flags.length || !canonical || !("origin" in canonical) || typeof canonical.origin !== "string" ||
      new URL(canonical.origin).origin !== canonical.origin || !/^https?:/.test(canonical.origin) ||
      !canonical.path?.startsWith("/") || Object.hasOwn(canonical, "endpoint")) throw new Error("Malformed canonical origin");
    location = { path: canonical.path, parentTree: canonical.parentTree,
      endpoint: canonical.origin + "/@@" + encodeURIComponent(id), ...(canonical.url ? { url: canonical.url } : {}) };
  }
  return { id, access, root, conflicted, canonical: location, update: tree.commitId,
    kind: flags.length ? "tree-configuration" : "ordinary" };
}

import { chmod, mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type NodeId, OWNER_ONLY_DIR_MODE } from "@mesh/domain";
import { type IdentityProvider, loadOrCreateIdentity } from "@mesh/identity";
import { createSilentLogger, type MeshLogger } from "@mesh/logging";
import type { InProcessNode } from "@mesh/node-core";
import type { IncomingExecuteHandler, SignedGrant } from "@mesh/protocol";
import { createSqliteMeshStore } from "@mesh/session-sqlite";
import { announceAndDiscover } from "./announce.js";
import { createCheckpointHooks } from "./checkpoint-hooks.js";
import { createCoreNode } from "./core-node.js";
import { NODE_NAME } from "./defaults.js";
import { defined } from "./defined.js";
import { createDisposers, type Disposers } from "./disposers.js";
import { describeNode, type ExecutorSet, selectExecutors } from "./executor-set.js";
import { createGossipedExecutors } from "./gossiped-executors.js";
import { readNodeGrant } from "./grant-file.js";
import type { Libp2pBundle } from "./libp2p-bundle.js";
import {
  type ParsedStartNodeOptions,
  resolveCheckpointExport,
  type StartNodeOptions,
  StartNodeOptionsSchema,
} from "./options.js";
import { createPeerHooks } from "./peer-hooks.js";
import { createStop, type RunningNode } from "./running-node.js";
import {
  assertExposureAllowed,
  type BindPlan,
  resolveBindPlan,
  resolveListeners,
} from "./start-checks.js";
import { createNodeHttpTransport, createNodeLibp2p, type TransportContext } from "./transports.js";

export type { NodeStats, RunningNode } from "./running-node.js";

interface Preflight {
  options: ParsedStartNodeOptions;
  plan: BindPlan;
  logger: MeshLogger;
  grant: SignedGrant | undefined;
  tls: { cert: Buffer; key: Buffer } | undefined;
}

/** Everything that can refuse the configuration, before any state is created. */
async function preflight(input: StartNodeOptions): Promise<Preflight> {
  const options = StartNodeOptionsSchema.parse(input);
  const logger = (options.logger ?? createSilentLogger()).child({
    component: NODE_NAME,
  });
  const listeners = resolveListeners(options);
  const plan = resolveBindPlan(options, listeners);
  const grant = options.grant === undefined ? undefined : await readNodeGrant(options.grant);
  assertExposureAllowed(options, plan);
  const tls = plan.hasTls
    ? {
        cert: await readFile(defined(options.tlsCertPath)),
        key: await readFile(defined(options.tlsKeyPath)),
      }
    : undefined;
  return { options, plan, logger, grant, tls };
}

async function prepareDataDir(dataDir: string): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: OWNER_ONLY_DIR_MODE });
  if (os.platform() !== "win32") {
    await chmod(dataDir, OWNER_ONLY_DIR_MODE);
  }
}

interface Assembly {
  preflight: Preflight;
  disposers: Disposers;
  store: ReturnType<typeof createSqliteMeshStore>;
  identity: IdentityProvider;
  nodeId: NodeId;
  /** Set once the HTTP or libp2p listener is bound. */
  bound: { baseUrl: string };
}

interface Assembled {
  node: InProcessNode;
  http: ReturnType<typeof createNodeHttpTransport>;
  libp2p: Libp2pBundle | null;
  gossiped: ReturnType<typeof createGossipedExecutors> | null;
}

async function assemble(assembly: Assembly, identityPath: string): Promise<Assembled> {
  const { options, plan, logger, grant, tls } = assembly.preflight;
  const { disposers, store, identity, nodeId, bound } = assembly;
  const startedAtMs = Date.now();
  const executors: ExecutorSet = await selectExecutors(options);
  let node: InProcessNode;
  const context: TransportContext = {
    options,
    identity,
    identityPath,
    nodeId,
    description: describeNode(identity, nodeId, executors),
    hooks: createCheckpointHooks(
      () => node,
      resolveCheckpointExport(
        plan.reachable,
        options.checkpointToken,
        options.allowOpenCheckpoints,
      ),
    ),
  };
  const http = createNodeHttpTransport(
    context,
    { startedAtMs, baseUrl: () => bound.baseUrl, sessionCount: () => store.sessionCount() },
    tls,
  );
  disposers.add(() => http.close());
  const libp2p = plan.wantsLibp2p ? await createNodeLibp2p(context) : null;
  if (libp2p !== null) disposers.add(() => libp2p.transport.close());
  const gossiped = libp2p !== null && options.gossip ? createGossipedExecutors() : null;

  node = createCoreNode({
    options,
    identity,
    nodeId,
    logger,
    executors,
    store,
    grant,
    peerHooks: createPeerHooks({
      http,
      libp2p,
      gossiped,
      checkpointToken: options.checkpointToken,
    }),
  });
  return { node, http, libp2p, gossiped };
}

interface BoundUrls {
  http: string | null;
  libp2p: string | null;
}

async function listen(assembly: Assembly, parts: Assembled): Promise<BoundUrls> {
  const { plan } = assembly.preflight;
  const { disposers, bound } = assembly;
  const { node, http, libp2p, gossiped } = parts;
  const handle: IncomingExecuteHandler = (envelope, handleOptions) =>
    node.handle(envelope, handleOptions);
  const urls: BoundUrls = { http: null, libp2p: null };

  if (plan.wantsHttp) {
    urls.http = (await http.listen(handle)).baseUrl;
    bound.baseUrl = urls.http;
  }
  if (libp2p !== null) {
    urls.libp2p = (await libp2p.transport.listen(handle)).baseUrl;
    if (urls.http === null) bound.baseUrl = urls.libp2p;
    const subscribe = libp2p.transport.subscribeCapabilities;
    if (gossiped !== null && subscribe !== undefined) {
      disposers.add(subscribe((record) => gossiped.remember(record)));
    }
  }
  return urls;
}

/** Disposes what was built when a later startup step fails. */
async function disposingOnFailure<T>(disposers: Disposers, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    await disposers.disposeAll().catch(() => undefined);
    throw error;
  }
}

export async function startNode(input: StartNodeOptions): Promise<RunningNode> {
  const checked = await preflight(input);
  const { options, logger } = checked;
  await prepareDataDir(options.dataDir);

  const disposers = createDisposers();
  const store = createSqliteMeshStore(path.join(options.dataDir, "sessions.sqlite"));
  disposers.add(() => store.close());
  const identityPath = path.join(options.dataDir, "identity.json");
  const identity = await loadOrCreateIdentity(identityPath);
  const nodeId = await identity.getNodeId();
  const assembly: Assembly = {
    preflight: checked,
    disposers,
    store,
    identity,
    nodeId,
    bound: { baseUrl: "" },
  };

  const parts = await assemble(assembly, identityPath);
  const urls = await disposingOnFailure(disposers, () => listen(assembly, parts));
  const { baseUrl } = assembly.bound;
  const nostrRelaysAccepted = await disposingOnFailure(disposers, () =>
    announceAndDiscover({
      options,
      identity,
      nodeId: nodeId as string,
      logger,
      disposers,
      libp2p: parts.libp2p,
      httpBaseUrl: urls.http,
      baseUrl,
    }),
  );

  const libp2pUrl = urls.libp2p;
  logger.info({
    event: "node.started",
    nodeId: nodeId as string,
    baseUrl,
    ...(libp2pUrl === null ? {} : { libp2pUrl }),
    transport: options.transport,
    executor: options.executor,
    peerCount: options.peers.length,
    mdns: options.mdns,
    nostr: options.nostr,
  });

  return {
    baseUrl,
    ...(libp2pUrl === null
      ? {}
      : { libp2pUrl, libp2pUrls: defined(parts.libp2p).transport.multiaddrs() }),
    ...(options.nostr ? { nostrRelaysAccepted } : {}),
    nodeId: nodeId as string,
    stop: createStop(() => disposers.disposeAll(), logger, nodeId as string, baseUrl),
  };
}

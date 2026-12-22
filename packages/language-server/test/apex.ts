import { HostWorkspace } from "@tatzeroko/core";
import { loadBackend } from "@tatzeroko/native";
import {
	type ApexBackend,
	type ApexBackendKind,
	loadApexBackend,
} from "../src/apex-backend";

type StartedApex = Extract<ApexBackend, { runtime: unknown }>;

/** The requested build of the Apex engine, started; the service disposes it. */
export const loadApex = (kind: ApexBackendKind = "native"): StartedApex => {
	const apex = loadApexBackend(kind);
	if ("failure" in apex || apex.fallbacks.length > 0) {
		throw new Error(`build:rust has not built the ${kind} engine`);
	}
	return apex;
};

const runtime = loadBackend("native").createRuntime(1);

/** An empty workspace over the native engine, freed with the process. */
export const createWorkspace = (): HostWorkspace =>
	new HostWorkspace((schema) => runtime.createSemanticWorkspace(schema));

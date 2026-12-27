import { runQuery } from "./scheduler";
import { resolveOriginalDefinition } from "./source-map";
import type { OverlayContext, OverlayDiagnostic, OverlayHover } from "./types";

/** TypeScript's `DiagnosticCategory`, by value. */
const SEVERITY_BY_CATEGORY: ReadonlyArray<OverlayDiagnostic["severity"]> = [
	"warning",
	"error",
	"hint",
	"information",
];

export const queryDiagnostics = (
	context: OverlayContext,
	file: string,
): Promise<ReadonlyArray<OverlayDiagnostic> | undefined> =>
	runQuery(context, file, async (project, scriptFile) => {
		const diagnostics =
			await project.program.getSemanticDiagnostics(scriptFile);

		return diagnostics.map(
			(diagnostic): OverlayDiagnostic => ({
				code: diagnostic.code,
				start: diagnostic.pos,
				end: diagnostic.end,
				message: diagnostic.text,
				// An unknown category is reported as an error, as TypeScript's own
				// language server does.
				severity: SEVERITY_BY_CATEGORY[diagnostic.category] ?? "error",
			}),
		);
	});

/**
 * Whether the value named at each offset has a type other than `any`. An
 * offset with no type, or one TypeScript could not resolve, is false.
 */
export const queryTypedAt = (
	context: OverlayContext,
	file: string,
	offsets: ReadonlyArray<number>,
): Promise<ReadonlyArray<boolean> | undefined> =>
	runQuery(context, file, async (project, scriptFile) => {
		const { checker } = project;

		return Promise.all(
			offsets.map(async (offset) => {
				const type = await checker.getTypeAtPosition(scriptFile, offset);
				return (
					type !== undefined && (await checker.typeToString(type)) !== "any"
				);
			}),
		);
	});

export const queryHover = (
	context: OverlayContext,
	file: string,
	offset: number,
): Promise<OverlayHover | undefined> =>
	runQuery(context, file, async (project, scriptFile) => {
		const { checker } = project;

		const symbol = await checker.getSymbolAtPosition(scriptFile, offset);
		const type = await checker.getTypeAtPosition(scriptFile, offset);
		if (!symbol || !type) {
			return undefined;
		}

		const definition = await resolveOriginalDefinition(
			context.state.virtualFiles,
			symbol,
		);

		return {
			name: symbol.name,
			type: await checker.typeToString(type),
			...(definition ? { definition } : {}),
		};
	});

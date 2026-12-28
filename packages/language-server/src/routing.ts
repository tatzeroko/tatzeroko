import type { ApexCompletion } from "@tatzeroko/core";
import { isApexFile, type Span } from "@tatzeroko/core";

/**
 * Controls which navigation results the language server is allowed to
 * provide, given the answers other extensions already give.
 */
export type RoutingOptions = {
	/**
	 * Enables navigation from JavaScript and TypeScript files, for clients
	 * without the TypeScript plugin.
	 */
	readonly scriptNavigation?: boolean;

	/**
	 * Enables Apex navigation, references, completion and signature help
	 * across undeclared project dependencies.
	 */
	readonly crossProjectApex?: boolean;

	/** `tatzeroko.apex.completion`; undefined means `auto`. */
	readonly apexCompletion?: FeatureMode;
	/** `tatzeroko.apex.signatureHelp`; undefined means `auto`. */
	readonly apexSignatureHelp?: FeatureMode;
	/** `tatzeroko.apex.documentSymbols`; undefined means `auto`. */
	readonly apexDocumentSymbols?: FeatureMode;
	/**
	 * Salesforce's `salesforcedx-vscode-apex.advanced.capabilities.documentSymbols`
	 * as the client reads it: `enabled` only when it is exactly that.
	 * Undefined when the client does not say.
	 */
	readonly salesforceDocumentSymbols?: "enabled" | "disabled";
	/**
	 * Whether Salesforce's Apex extension is installed and enabled in the
	 * client, as the client reports it. Undefined when it does not say.
	 */
	readonly salesforceApex?: "present" | "absent";
	/**
	 * Whether Salesforce's `apex-language-server-extension` is installed and
	 * enabled in the client. Undefined when it does not say.
	 */
	readonly salesforceApexLanguageServer?: "present" | "absent";
};

/**
 * How an Apex editor feature answers: `auto` where Salesforce's Apex server
 * does not, `always` everywhere Tatzeroko can, `off` never.
 */
export type FeatureMode = "auto" | "always" | "off";

/**
 * Whether Tatzeroko answers an Apex feature in a context.
 *
 * `auto` decides from facts available locally, never from another server's
 * answers, which no server can see: `isCoveredBySalesforce` is what the
 * `salesforce-coverage` suite measured for the pinned version of
 * Salesforce's extensions, and the client reports whether that extension is
 * installed and enabled. Where Salesforce's server does not answer, or its
 * extension is not there, Tatzeroko does. An extension that is present but
 * whose server cannot start is not visible through any documented API, so
 * `always` is the way to get every answer then.
 */
/** Contexts that are plain Apex: members, names, types and binds. */
const APEX_CONTEXTS: ReadonlySet<ApexCompletion["context"]> = new Set([
	"bind",
	"apex-member",
	"apex-name",
	"apex-type",
]);

/**
 * Whether Salesforce's pinned Apex server was measured to complete a context
 * (the `salesforce-coverage` suite): never in SOQL or in `new SObject(`;
 * Apex members, variables and types, a bind included, in the project it
 * reads only.
 */
export const isApexCompletionCoveredBySalesforce = (
	context: ApexCompletion["context"],
	isInSalesforceProject: boolean,
): boolean => APEX_CONTEXTS.has(context) && isInSalesforceProject;

export const shouldAnswerApexFeature = (
	mode: FeatureMode | undefined,
	isCoveredBySalesforce: boolean,
	salesforceApex: RoutingOptions["salesforceApex"],
): boolean => {
	if (mode === "off") {
		return false;
	}
	if (mode === "always" || !isCoveredBySalesforce) {
		return true;
	}
	return salesforceApex !== "present";
};

/**
 * Whether Tatzeroko answers document symbols in Apex. Salesforce supplies an
 * outline two ways, and `auto` yields to either. Its
 * `apex-language-server-extension` registers one unconditionally (the
 * `salesforce-language-server` suite), so its presence is enough. Its Apex
 * extension computes one too, but its client passes it on only when its
 * setting is exactly `enabled` (the `salesforce-coverage-symbols` suite).
 * Salesforce applies a change of that setting only when its server restarts,
 * and Tatzeroko follows it at once; `always` and `off` hold whatever
 * Salesforce's state.
 */
export const shouldAnswerApexDocumentSymbols = (
	options: RoutingOptions,
): boolean => {
	const {
		apexDocumentSymbols: mode = "auto",
		salesforceApex,
		salesforceApexLanguageServer,
		salesforceDocumentSymbols,
	} = options;
	if (mode === "auto" && salesforceApexLanguageServer === "present") {
		return false;
	}
	return shouldAnswerApexFeature(
		mode,
		salesforceDocumentSymbols === "enabled",
		salesforceApex,
	);
};

/** Project ownership and dependency information for navigation routing. */
export type ProjectLookup = {
	/** Determines whether two files belong to the same project. */
	sameProject(sourceFile: string, targetFile: string): boolean;

	/**
	 * Whether the package of `sourceFile` declares a dependency on the package
	 * of `targetFile` in its `sfdx-project.json`, so the org compiles one
	 * against the other.
	 */
	declaresDependency?(sourceFile: string, targetFile: string): boolean;
};

// Paths reach routing as the client sent them, so separators may be either.
const LWC_TEMPLATE_PATTERN = /[\\/]lwc[\\/][^\\/]+[\\/][^\\/]+\.html$/;
const SCRIPT_FILE_PATTERN = /\.(js|ts)$/;
const AURA_PATH_PATTERN = /[\\/]aura[\\/]/;

/** Templates of Lightning web components, where tags and attributes are ours. */
export const isLwcTemplate = (file: string): boolean =>
	LWC_TEMPLATE_PATTERN.test(file);

/** A template a component keeps in a subfolder, which `render` chooses. */
export const isNestedLwcTemplate = (file: string): boolean =>
	/[\\/]lwc[\\/][^\\/]+[\\/].+[\\/][^\\/]+\.html$/.test(file);

/**
 * Component scripts, which the TypeScript plugin answers in. Aura's scripts
 * (`$A.get("$Label.c.x")`) have no such plugin.
 */
const isComponentScript = (file: string): boolean =>
	SCRIPT_FILE_PATTERN.test(file) && !AURA_PATH_PATTERN.test(file);

/**
 * Whether a navigation result from `sourceFile` to `target` is ours to give:
 * the TypeScript plugin already answers in scripts, and Apex stays within its
 * project unless asked or declared.
 *
 * Beside Salesforce's Apex and LWC extensions Tatzeroko answers too, as they
 * do not answer everywhere. VS Code merges the answers, and shows a definition
 * that both give with the same place once.
 */
export const shouldReturnNavigationResult = (
	options: RoutingOptions,
	projects: ProjectLookup | undefined,
	sourceFile: string,
	target: Span,
): boolean => {
	const targetFile = target.file;

	// Script navigation is normally handled by the TypeScript plugin, which
	// never answers with places in templates.
	if (isComponentScript(sourceFile)) {
		return options.scriptNavigation === true || targetFile.endsWith(".html");
	}

	// Project restrictions only apply to Apex-to-Apex navigation.
	if (!isApexFile(sourceFile) || !isApexFile(targetFile)) {
		return true;
	}

	return canSeeApexDeclaration(options, projects, sourceFile, targetFile);
};

/**
 * Whether code in the Apex file `sourceFile` is shown an Apex declaration in
 * `targetFile`: one of its own project, or of a package it declares a
 * dependency on, or any when `crossProjectApex` is on. Definitions,
 * references, completion and signature help all keep to it.
 */
export const canSeeApexDeclaration = (
	options: RoutingOptions,
	projects: ProjectLookup | undefined,
	sourceFile: string,
	targetFile: string,
): boolean =>
	projects === undefined ||
	projects.sameProject(sourceFile, targetFile) ||
	options.crossProjectApex === true ||
	projects.declaresDependency?.(sourceFile, targetFile) === true;

/**
 * Whether a use found by a references search from `sourceFile` is ours to
 * give, where `declarations` are the definitions at the position asked about.
 *
 * The package that declares a dependency is the one whose code uses it, so a
 * use between Apex files is judged by whether its own project can see a
 * declaration, not by whether the asker can see the use: asked at a
 * declaration, uses in the packages that depend on it count. An Apex
 * declaration the asker could not navigate to counts for nothing. Metadata
 * declarations, which navigation does not keep within projects, everything
 * else, and a question without Apex declarations, are routed as navigation is.
 */
export const shouldReturnReference = (
	options: RoutingOptions,
	projects: ProjectLookup | undefined,
	sourceFile: string,
	declarations: ReadonlyArray<Span>,
	use: Span,
): boolean => {
	const apexDeclarations = declarations.filter(({ file }) => isApexFile(file));
	if (
		projects === undefined ||
		options.crossProjectApex === true ||
		apexDeclarations.length === 0 ||
		!isApexFile(sourceFile) ||
		!isApexFile(use.file)
	) {
		return shouldReturnNavigationResult(options, projects, sourceFile, use);
	}

	return apexDeclarations.some(
		(declaration) =>
			shouldReturnNavigationResult(
				options,
				projects,
				sourceFile,
				declaration,
			) &&
			(projects.sameProject(use.file, declaration.file) ||
				projects.declaresDependency?.(use.file, declaration.file) === true),
	);
};

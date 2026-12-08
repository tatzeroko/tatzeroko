/** The parts of an ApexDoc comment that typed declarations reuse. */
export type ApexDocInfo = {
	/**
	 * Untagged text before the first tag and the text of `@description`, line
	 * by line; an empty line separates paragraphs.
	 */
	description: string[];
	/** The text of `@param params`, which describes the parameter object itself. */
	paramSummary?: string[];
	paramDocs: Map<string, string[]>;
	returns?: string[];
	/** `@throws`, `@example`, `@see` and `@deprecated`, in the comment's order. */
	otherTags: Array<{ tag: OtherTag; lines: string[] }>;
};

/** ApexDoc tags rendered as the JSDoc tag of the same name. */
type OtherTag = "throws" | "example" | "see" | "deprecated";

/**
 * A line that starts a tag: `@` and a lower-case name, so that a line starting
 * with an annotation such as `@AuraEnabled` stays text. Whether ApexDoc tags
 * may be written in other case is not settled, so `@Param` stays text too.
 */
const TAG_PATTERN = /^@([a-z][\w-]*)(?:\s+(.*))?$/;
const PARAM_PATTERN = /^(\w+)\s*-?\s*(.*)$/;
/** A banner line of asterisks, such as a comment opening `/*****`. */
const BANNER_PATTERN = /^\s*\*+\s*$/;
/**
 * An `@word` at the start of text or after a space. TypeScript reads one as a
 * tag there, even in the middle of a line or in a code fence.
 */
const AT_WORD_PATTERN = /(^|\s)(@[^\s`]+)/g;
/**
 * Tags that end an `@example`, whose code may start a line with `@`: those
 * that `startSection` reads.
 */
const EXAMPLE_ENDING_TAGS = new Set([
	"description",
	"param",
	"return",
	"returns",
	"throws",
	"exception",
	"example",
	"see",
	"deprecated",
]);

/**
 * Renders an Apex method's ApexDoc as JSDoc for the declaration of its
 * imported function, which takes its arguments as one `params` object.
 * Empty when there is no comment.
 */
export function renderApexDocBlock(docComment?: string) {
	if (!docComment) {
		return "";
	}

	const info = parseApexDocComment(docComment);
	const lines = ["/**"];
	// An `@word` in text would be read as a tag: in backticks, it is code.
	const asText = (text: string) => text.replace(AT_WORD_PATTERN, "$1`$2`");
	const addText = (text: string[]) => {
		for (const line of text) {
			lines.push(` * ${asText(line)}`.trimEnd());
		}
	};
	const addTag = (tag: string, [first = "", ...rest]: string[]) => {
		lines.push(` * ${tag} ${asText(first)}`.trimEnd());
		addText(rest);
	};

	addText(info.description);
	addTag(
		"@param params -",
		info.paramSummary ?? ["The parameters for this call."],
	);
	for (const [name, paramLines] of info.paramDocs) {
		addTag(`@param params.${name} -`, paramLines);
	}
	if (info.returns) {
		addTag("@return", info.returns);
	}
	for (const other of info.otherTags) {
		if (other.tag === "example") {
			// Code starts on the line after the tag, as in JSDoc.
			lines.push(" * @example");
			addText(other.lines);
		} else {
			addTag(`@${other.tag}`, other.lines);
		}
	}
	lines.push(" */\n");

	return `${lines.join("\n")}`;
}

/**
 * Reads an ApexDoc comment into the sections declarations reuse. Each tag
 * starts a section that runs to the next tag; inside `@example`, only a tag in
 * `EXAMPLE_ENDING_TAGS` ends it. A line of only asterisks counts as empty.
 * Line breaks are kept, runs of empty lines become one and empty lines at a
 * section's ends are dropped; indentation is kept only in `@example`. A
 * section of another tag (such as `@author`), of `@param` without a name, or
 * of a repeated `@return` is dropped.
 */
export function parseApexDocComment(comment: string): ApexDocInfo {
	const commentLines = comment
		.replace(/^\/\*\*/, "")
		.replace(/\*\/$/, "")
		.split(/\r?\n/)
		.map((line) =>
			BANNER_PATTERN.test(line)
				? ""
				: line.replace(/^\s*\*(?!\/) ?/, "").trimEnd(),
		);

	const info: ApexDocInfo = {
		description: [],
		paramDocs: new Map(),
		otherTags: [],
	};
	// The section the current line adds to; undefined while one is dropped.
	let section: string[] | undefined = info.description;
	let isExample = false;
	for (const line of commentLines) {
		const tagMatch = line.trim().match(TAG_PATTERN);
		if (tagMatch && (!isExample || EXAMPLE_ENDING_TAGS.has(tagMatch[1]))) {
			const [, tag, text = ""] = tagMatch;
			section = startSection(info, tag, text);
			isExample = tag === "example";
			continue;
		}
		if (section) {
			section.push(isExample ? line : line.trim());
		}
	}

	info.description = tidy(info.description);
	info.paramSummary = info.paramSummary && tidy(info.paramSummary);
	for (const [name, lines] of info.paramDocs) {
		info.paramDocs.set(name, tidy(lines));
	}
	info.returns = info.returns && tidy(info.returns);
	for (const other of info.otherTags) {
		other.lines = tidy(other.lines);
	}

	return info;
}

/**
 * Starts the section of a tag whose first line is `text`, and returns its
 * lines, or undefined when the section is dropped.
 */
function startSection(
	info: ApexDocInfo,
	tag: string,
	text: string,
): string[] | undefined {
	const firstLines = text ? [text.trim()] : [];
	switch (tag) {
		case "description": {
			if (info.description.length > 0) {
				info.description.push("");
			}
			info.description.push(...firstLines);
			return info.description;
		}
		case "param": {
			const paramMatch = text.match(PARAM_PATTERN);
			if (!paramMatch) {
				return undefined;
			}
			const lines = paramMatch[2].trim() ? [paramMatch[2].trim()] : [];
			if (paramMatch[1] === "params") {
				info.paramSummary = lines;
			} else {
				info.paramDocs.set(paramMatch[1], lines);
			}
			return lines;
		}
		case "return":
		case "returns": {
			if (info.returns !== undefined) {
				return undefined;
			}
			info.returns = firstLines;
			return info.returns;
		}
		case "throws":
		case "exception":
		case "example":
		case "see":
		case "deprecated": {
			const other: ApexDocInfo["otherTags"][number] = {
				tag: tag === "exception" ? "throws" : tag,
				lines: firstLines,
			};
			info.otherTags.push(other);
			return other.lines;
		}
		default:
			return undefined;
	}
}

/** A section's lines without empty lines at its ends or in a row. */
function tidy(lines: string[]): string[] {
	const tidied: string[] = [];
	for (const line of lines) {
		const isEmpty = line.trim() === "";
		if (isEmpty && (tidied.length === 0 || tidied[tidied.length - 1] === "")) {
			continue;
		}
		tidied.push(isEmpty ? "" : line);
	}
	if (tidied[tidied.length - 1] === "") {
		tidied.pop();
	}

	return tidied;
}

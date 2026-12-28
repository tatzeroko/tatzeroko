/**
 * Keeps definitions from ending in a virtual file, for editors that can only
 * open a file from disk.
 *
 * tsserver moves a position in a declaration through its source map to the
 * next mapped one, and leaves it where it is after the last. Declarations map
 * only names that have a place in Apex or metadata, so a definition is made to
 * point at one of them, or is left out.
 */
import type * as ts from "typescript/lib/tsserverlibrary";
import { isVirtual } from "./virtual-files";

type ReadFile = (file: string) => string | undefined;

export const decorateVirtualDefinitions = (
	service: ts.LanguageService,
	readFile: ReadFile,
): void => {
	const keep = <T extends ts.DocumentSpan>(
		definitions: readonly T[] | undefined,
	): T[] | undefined =>
		definitions?.flatMap((definition) => {
			const mapped = toMapped(service, readFile, definition);
			return mapped ? [mapped] : [];
		});

	const getDefinitionAtPosition = service.getDefinitionAtPosition.bind(service);
	service.getDefinitionAtPosition = (...args) =>
		keep(getDefinitionAtPosition(...args));

	const getDefinitionAndBoundSpan =
		service.getDefinitionAndBoundSpan.bind(service);
	service.getDefinitionAndBoundSpan = (...args) => {
		const result = getDefinitionAndBoundSpan(...args);
		return result && { ...result, definitions: keep(result.definitions) };
	};

	const getTypeDefinitionAtPosition =
		service.getTypeDefinitionAtPosition.bind(service);
	service.getTypeDefinitionAtPosition = (...args) =>
		keep(getTypeDefinitionAtPosition(...args));
};

/**
 * The definition as it is when it is on disk or mapped exactly; else moved to
 * the first mapped name of the declaration around it; else undefined.
 */
const toMapped = <T extends ts.DocumentSpan>(
	service: ts.LanguageService,
	readFile: ReadFile,
	definition: T,
): T | undefined => {
	const { fileName, textSpan } = definition;
	if (!isVirtual(fileName)) {
		return definition;
	}

	const sourceFile = service.getProgram()?.getSourceFile(fileName);
	const map = readFile(`${fileName}.map`);
	if (!sourceFile || !map) {
		return undefined;
	}

	const mapped = mappedPositions(sourceFile, map);
	if (mapped.includes(textSpan.start)) {
		return definition;
	}

	// The file itself, as a module name leads to it, is its first mapped name.
	const around =
		textSpan.start === 0
			? sourceFile
			: sourceFile.statements.find(
					(statement) =>
						statement.pos <= textSpan.start && textSpan.start < statement.end,
				);
	const start = mapped.find(
		(position) => around && around.pos <= position && position < around.end,
	);

	return start === undefined
		? undefined
		: {
				...definition,
				textSpan: { start, length: 0 },
				contextSpan: undefined,
			};
};

const BASE64 =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** The positions of a declaration that its source map has an origin for. */
const mappedPositions = (sourceFile: ts.SourceFile, map: string): number[] => {
	const { mappings } = JSON.parse(map) as { readonly mappings: string };
	const lineStarts = sourceFile.getLineStarts();

	return mappings.split(";").flatMap((line, index) => {
		let column = 0;
		return line
			.split(",")
			.filter(Boolean)
			.map((segment) => {
				column += firstNumber(segment);
				return (lineStarts[index] ?? 0) + column;
			});
	});
};

/** A segment's first value, the column, as base64 VLQ. */
const firstNumber = (segment: string): number => {
	let value = 0;
	let shift = 0;
	for (const character of segment) {
		const digit = BASE64.indexOf(character);
		value += (digit & 31) << shift;
		shift += 5;
		if ((digit & 32) === 0) {
			break;
		}
	}
	// The lowest bit is the sign.
	return value & 1 ? -(value >>> 1) : value >>> 1;
};

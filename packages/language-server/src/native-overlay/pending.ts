import type { OverlayState } from "./types";

/** Scripts, declarations and configs: the files TypeScript 7 reads. */
export const READ_BY_TYPESCRIPT_PATTERN = /\.(?:[cm]?[jt]s|json)$/;

/** Records a file for the next snapshot to report created and changed. */
export const recordCreated = (state: OverlayState, file: string): void => {
	state.deletedFiles.delete(file);
	state.createdFiles.add(file);
	state.changedFiles.add(file);
};

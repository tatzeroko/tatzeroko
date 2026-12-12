/**
 * Interns strings and gives each case-insensitive identifier a small id.
 *
 * Every stored string is copied: V8 substrings keep their whole source file
 * alive, which would otherwise pin the text of every indexed class in memory.
 *
 * Entries stay while an owner (see `retain`) holds them, so a file's strings
 * and ids can be released when its facts are.
 */
export class SymbolPool {
	private readonly strings = new Map<string, string>();
	private readonly ids = new Map<string, number>();
	private readonly lists = new Map<string, ReadonlyArray<string>>();
	private readonly byLower = new Map<string, number>();
	/** Spellings of each id, so a dead id's maps can be cleared whole. */
	private readonly spellings = new Map<number, Set<string>>();
	/** The lower-case key each id was assigned from. */
	private readonly lowerById = new Map<number, string>();
	/** Ids count up and are never reused, so a released id cannot collide. */
	private nextId = 0;
	/** Owners' held keys, and how many owners hold each key. */
	private readonly owners = new Map<string, Held>();
	private readonly stringUses = new Map<string, number>();
	private readonly idUses = new Map<number, number>();
	private readonly listUses = new Map<string, number>();
	/** Entries interned but not held by an owner yet; see `trim`. */
	private readonly unownedStrings = new Set<string>();
	private readonly unownedLists = new Set<string>();
	/** Whether `intern` and `list` record unclaimed entries for `trim`. */
	private unclaimed = false;

	/**
	 * Starts recording entries that no owner claims, so `trim` can drop those
	 * an extraction interned but its facts never kept. A pool without owners
	 * leaves this off, as every entry would be unclaimed.
	 */
	trackUnclaimed() {
		this.unclaimed = true;
	}

	/** The pool's copy of an equal string, made on first sight. */
	intern(value: string): string {
		const known = this.strings.get(value);
		if (known !== undefined) {
			return known;
		}

		const copy = Buffer.from(value, "utf8").toString("utf8");
		this.strings.set(copy, copy);
		if (this.unclaimed) {
			this.unownedStrings.add(copy);
		}
		return copy;
	}

	/**
	 * A dense id shared by every spelling of an identifier that differs only
	 * in case. Ids count up from 0 in order of first appearance.
	 */
	id(identifier: string): number {
		const known = this.ids.get(identifier);
		if (known !== undefined) {
			return known;
		}

		const copy = this.intern(identifier);
		const lower = this.intern(copy.toLowerCase());
		// The id's own maps keep both spellings, not an owner.
		this.unownedStrings.delete(copy);
		this.unownedStrings.delete(lower);
		let id = this.byLower.get(lower);
		if (id === undefined) {
			id = this.nextId++;
			this.byLower.set(lower, id);
			this.lowerById.set(id, lower);
		}
		this.ids.set(copy, id);
		const spellings = this.spellings.get(id);
		if (spellings) {
			spellings.add(copy);
		} else {
			this.spellings.set(id, new Set([copy]));
		}

		return id;
	}

	/**
	 * One frozen list for equal lists. Arrays built by pushing keep room for 17
	 * entries, which costs more than the few names they usually hold.
	 */
	list(values: ReadonlyArray<string>): ReadonlyArray<string> {
		const key = values.join("\0");
		const known = this.lists.get(key);
		if (known) {
			return known;
		}

		const copy = Object.freeze(values.slice());
		this.lists.set(key, copy);
		if (this.unclaimed) {
			this.unownedLists.add(key);
		}
		return copy;
	}

	/** The id of an identifier already seen in any case; never assigns one. */
	lookup(identifier: string): number | undefined {
		return this.byLower.get(identifier.toLowerCase());
	}

	/**
	 * Records everything `owner` holds, replacing what it held before. An
	 * entry is kept while any owner holds it, so overlapping files keep their
	 * shared strings and a file's own entries go when its facts are released.
	 */
	retain(
		owner: string,
		strings: ReadonlySet<string>,
		ids: ReadonlySet<number>,
		lists: Iterable<ReadonlyArray<string>>,
	): void {
		const heldLists = new Set<string>();
		for (const values of lists) {
			heldLists.add(values.join("\0"));
		}
		const next: Held = {
			strings,
			ids,
			lists: heldLists,
		};

		const held = this.owners.get(owner);
		if (!held) {
			for (const value of next.strings) {
				this.holdString(value);
			}
			for (const id of next.ids) {
				this.holdId(id);
			}
			for (const key of next.lists) {
				this.holdList(key);
			}
		} else {
			// Hold what is new before releasing what is gone, so an entry both
			// sides hold is never dropped in between.
			for (const value of next.strings) {
				if (!held.strings.has(value)) {
					this.holdString(value);
				}
			}
			for (const id of next.ids) {
				if (!held.ids.has(id)) {
					this.holdId(id);
				}
			}
			for (const key of next.lists) {
				if (!held.lists.has(key)) {
					this.holdList(key);
				}
			}
			for (const value of held.strings) {
				if (!next.strings.has(value)) {
					this.releaseString(value);
				}
			}
			for (const id of held.ids) {
				if (!next.ids.has(id)) {
					this.releaseId(id);
				}
			}
			for (const key of held.lists) {
				if (!next.lists.has(key)) {
					this.releaseList(key);
				}
			}
		}

		if (
			next.strings.size === 0 &&
			next.ids.size === 0 &&
			next.lists.size === 0
		) {
			this.owners.delete(owner);
		} else {
			this.owners.set(owner, next);
		}
	}

	/** Releases everything `owner` holds; false when it held nothing. */
	release(owner: string): boolean {
		const held = this.owners.get(owner);
		if (!held) {
			return false;
		}
		this.owners.delete(owner);
		for (const value of held.strings) {
			this.releaseString(value);
		}
		for (const id of held.ids) {
			this.releaseId(id);
		}
		for (const key of held.lists) {
			this.releaseList(key);
		}
		return true;
	}

	/** The number of distinct case-insensitive identifiers the pool holds. */
	get size() {
		return this.byLower.size;
	}

	/** The number of distinct strings the pool holds; diagnostics and tests. */
	get stringCount() {
		return this.strings.size;
	}

	/** The number of distinct lists the pool holds; diagnostics and tests. */
	get listCount() {
		return this.lists.size;
	}

	private holdString(value: string) {
		this.unownedStrings.delete(value);
		this.stringUses.set(value, (this.stringUses.get(value) ?? 0) + 1);
	}

	private releaseString(value: string) {
		const uses = this.stringUses.get(value);
		if (uses === undefined) {
			return;
		}
		if (uses > 1) {
			this.stringUses.set(value, uses - 1);
			return;
		}

		this.unownedStrings.delete(value);
		this.stringUses.delete(value);
		this.strings.delete(value);
		this.ids.delete(value);
	}

	private holdId(id: number) {
		this.idUses.set(id, (this.idUses.get(id) ?? 0) + 1);
	}

	private releaseId(id: number) {
		const uses = this.idUses.get(id);
		if (uses === undefined) {
			return;
		}
		if (uses > 1) {
			this.idUses.set(id, uses - 1);
			return;
		}

		this.idUses.delete(id);
		for (const spelling of this.spellings.get(id) ?? []) {
			this.unownedStrings.delete(spelling);
			this.ids.delete(spelling);
			if (!this.stringUses.has(spelling)) {
				this.strings.delete(spelling);
			}
		}
		this.spellings.delete(id);
		const lower = this.lowerById.get(id);
		if (lower !== undefined) {
			this.unownedStrings.delete(lower);
			this.byLower.delete(lower);
			this.lowerById.delete(id);
			if (!this.stringUses.has(lower)) {
				this.strings.delete(lower);
			}
		}
	}

	private holdList(key: string) {
		this.unownedLists.delete(key);
		// A list the pool never made (an empty member list, say) holds nothing.
		if (this.lists.has(key)) {
			this.listUses.set(key, (this.listUses.get(key) ?? 0) + 1);
		}
	}

	private releaseList(key: string) {
		const uses = this.listUses.get(key);
		if (uses === undefined) {
			return;
		}
		if (uses > 1) {
			this.listUses.set(key, uses - 1);
			return;
		}

		this.unownedLists.delete(key);
		this.listUses.delete(key);
		this.lists.delete(key);
	}

	/**
	 * Drops entries interned while reading a file that its facts never kept,
	 * such as an annotation head before a declaration the parser gave up on.
	 * An exact spelling or lower-case key of a live id is kept by that id.
	 * Call after every file of a batch has been stored.
	 */
	trim() {
		for (const value of this.unownedStrings) {
			this.unownedStrings.delete(value);
			if (
				this.stringUses.has(value) ||
				this.ids.has(value) ||
				this.byLower.has(value)
			) {
				continue;
			}
			this.strings.delete(value);
		}
		for (const key of this.unownedLists) {
			this.unownedLists.delete(key);
			if (!this.listUses.has(key)) {
				this.lists.delete(key);
			}
		}
	}
}

/** Pool entries one owner holds, replaced as a whole by `retain`. */
type Held = {
	readonly strings: ReadonlySet<string>;
	readonly ids: ReadonlySet<number>;
	readonly lists: ReadonlySet<string>;
};

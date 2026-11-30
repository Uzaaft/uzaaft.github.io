/**
 * A live libghostty-vt terminal and the grid snapshots a renderer draws from.
 *
 * Callers write bytes and read snapshots; the wasm handles, iterator lifetimes,
 * and scratch allocations stay in here.
 *
 * Two ABI details this module encodes, both of which trap or corrupt if you get
 * them wrong (see example/c-vt-render/src/main.c):
 *
 *  - Iterator constructors take an *allocator*, not the render state. They
 *    produce an unbound iterator that `_get` then binds.
 *  - `_get`/`_row_get` take the *address of* a handle, not the handle. The
 *    opaque slot holding it must outlive every use of the iterator, so slots
 *    are owned for the lifetime of this object rather than scoped per call.
 */

import { err, ok, type Result } from '#lib/prelude.ts';
import { VtModule } from './module';
import { GHOSTTY_SUCCESS, VtCallFailed } from './result';

/* --- render.h enums --- */

const DATA_COLS = 1;
const DATA_ROWS = 2;
const DATA_DIRTY = 3;
const DATA_ROW_ITERATOR = 4;
const DATA_COLOR_BACKGROUND = 5;
const DATA_COLOR_FOREGROUND = 6;
const DATA_CURSOR_VISUAL_STYLE = 10;
const DATA_CURSOR_VISIBLE = 11;
const DATA_CURSOR_VIEWPORT_HAS_VALUE = 14;
const DATA_CURSOR_VIEWPORT_X = 15;
const DATA_CURSOR_VIEWPORT_Y = 16;

const OPTION_DIRTY = 0;

const ROW_DATA_DIRTY = 1;
const ROW_DATA_RAW = 2;
const ROW_DATA_CELLS = 3;
const ROW_OPTION_DIRTY = 0;

const CELLS_DATA_RAW = 1;
const CELLS_DATA_STYLE = 2;
const CELLS_DATA_BG_COLOR = 5;
const CELLS_DATA_FG_COLOR = 6;
const CELLS_DATA_HAS_STYLING = 8;
const CELLS_DATA_GRAPHEMES_UTF8 = 9;

const CELL_DATA_HAS_HYPERLINK = 7;
const ROW_DATA_HAS_HYPERLINK = 5;
const POINT_TAG_VIEWPORT = 1;

const TERMINAL_OPTION_COLOR_FOREGROUND = 12;
const TERMINAL_OPTION_COLOR_BACKGROUND = 13;
const TERMINAL_OPTION_KITTY_IMAGE_STORAGE_LIMIT = 16;

/** Ghostty's default window foreground/background from `src/config/Config.zig`. */
export const GHOSTTY_DEFAULT_FOREGROUND: Rgb = { r: 0xff, g: 0xff, b: 0xff };
export const GHOSTTY_DEFAULT_BACKGROUND: Rgb = { r: 0x28, g: 0x2c, b: 0x34 };

/** Longest UTF-8 grapheme cluster we read from a single cell. */
const GRAPHEME_CAP = 64;
const HYPERLINK_CAP = 2048;

export type Dirty = 'none' | 'partial' | 'full';

export type CursorShape = 'bar' | 'block' | 'underline' | 'block-hollow';

const CURSOR_SHAPES: readonly CursorShape[] = ['bar', 'block', 'underline', 'block-hollow'];

export interface Rgb {
	readonly r: number;
	readonly g: number;
	readonly b: number;
}

/** A run of adjacent cells sharing every visual attribute. */
export interface CellRun {
	readonly x: number;
	readonly text: string;
	/** `null` means "use the terminal default", per the render.h contract. */
	readonly fg: Rgb | null;
	readonly bg: Rgb | null;
	readonly bold: boolean;
	readonly italic: boolean;
	readonly underline: boolean;
	readonly inverse: boolean;
	/** OSC 8 destination shared by this run, or `null` for ordinary text. */
	readonly uri: string | null;
}

export interface GridRow {
	readonly y: number;
	readonly dirty: boolean;
	readonly runs: readonly CellRun[];
}

export interface Cursor {
	readonly x: number;
	readonly y: number;
	readonly shape: CursorShape;
}

/** Host-owned pixels: no borrowed WASM pointer survives a terminal write. */
export interface TerminalImage {
	readonly id: number;
	readonly generation: bigint;
	readonly width: number;
	readonly height: number;
	readonly format: number;
	readonly pixels: Uint8Array;
}

export interface ImagePlacement {
	readonly image: TerminalImage;
	readonly column: number;
	readonly row: number;
	readonly xOffset: number;
	readonly yOffset: number;
	readonly width: number;
	readonly height: number;
	readonly sourceX: number;
	readonly sourceY: number;
	readonly sourceWidth: number;
	readonly sourceHeight: number;
	readonly z: number;
}

export interface GridSnapshot {
	readonly cols: number;
	readonly rows: number;
	readonly dirty: Dirty;
	readonly foreground: Rgb;
	readonly background: Rgb;
	readonly cursor: Cursor | null;
	readonly lines: readonly GridRow[];
	readonly images: readonly ImagePlacement[];
}

interface RunStyle {
	readonly fg: Rgb | null;
	readonly bg: Rgb | null;
	readonly bold: boolean;
	readonly italic: boolean;
	readonly underline: boolean;
	readonly inverse: boolean;
	readonly uri: string | null;
}

const sameStyle = (a: RunStyle, b: RunStyle): boolean =>
	a.bold === b.bold &&
	a.italic === b.italic &&
	a.underline === b.underline &&
	a.inverse === b.inverse &&
	a.uri === b.uri &&
	a.fg?.r === b.fg?.r &&
	a.fg?.g === b.fg?.g &&
	a.fg?.b === b.fg?.b &&
	a.bg?.r === b.bg?.r &&
	a.bg?.g === b.bg?.g &&
	a.bg?.b === b.bg?.b;

export class VtTerminal {
	private disposed = false;
	private readonly images = new Map<number, TerminalImage>();

	private constructor(
		private readonly vt: VtModule,
		private readonly terminal: number,
		private readonly renderState: number,
		/** Slots must outlive the iterators they hold — see the module doc. */
		private readonly iterSlot: number,
		private readonly cellsSlot: number,
		/** Reused per-frame scratch, so a repaint does not churn the allocator. */
		private readonly scratchPtr: number,
		private readonly scratchSize: number,
		private readonly stylePtr: number,
		private readonly styleSize: number,
		private readonly bufferPtr: number,
		private readonly bufferSize: number,
		private readonly textPtr: number,
		private readonly pointPtr: number,
		private readonly pointSize: number,
		private readonly gridRefPtr: number,
		private readonly gridRefSize: number,
		private readonly hyperlinkPtr: number,
		private readonly styleFlagsOffset: number,
		private readonly bufferOffsets: {
			readonly ptr: number;
			readonly cap: number;
			readonly len: number;
		},
		private readonly pointOffsets: {
			readonly tag: number;
			readonly value: number;
			readonly coordinateX: number;
			readonly coordinateY: number;
		}
	) {}

	static create(
		vt: VtModule,
		cols: number,
		rows: number
	): Result<VtTerminal, VtCallFailed> {
		const e = vt.exports;

		const termSlot = e.ghostty_wasm_alloc_opaque();
		const termCode = e.ghostty_terminal_new(0, termSlot, cols, rows);
		if (termCode !== GHOSTTY_SUCCESS) {
			e.ghostty_wasm_free_opaque(termSlot);
			return err(new VtCallFailed('ghostty_terminal_new', termCode));
		}
		const terminal = vt.readPointer(termSlot);
		e.ghostty_wasm_free_opaque(termSlot);

		// Configure Ghostty's default foreground/background so render_state
		// reports #ffffff on #282c34 instead of unset defaults.
		const fgCode = vt.withScratch(3, (ptr) => {
			vt.bytes(ptr, 3).set([
				GHOSTTY_DEFAULT_FOREGROUND.r,
				GHOSTTY_DEFAULT_FOREGROUND.g,
				GHOSTTY_DEFAULT_FOREGROUND.b
			]);
			return e.ghostty_terminal_set(terminal, TERMINAL_OPTION_COLOR_FOREGROUND, ptr);
		});
		if (fgCode !== GHOSTTY_SUCCESS) {
			e.ghostty_terminal_free(terminal);
			return err(new VtCallFailed('ghostty_terminal_set(COLOR_FOREGROUND)', fgCode));
		}

		const bgCode = vt.withScratch(3, (ptr) => {
			vt.bytes(ptr, 3).set([
				GHOSTTY_DEFAULT_BACKGROUND.r,
				GHOSTTY_DEFAULT_BACKGROUND.g,
				GHOSTTY_DEFAULT_BACKGROUND.b
			]);
			return e.ghostty_terminal_set(terminal, TERMINAL_OPTION_COLOR_BACKGROUND, ptr);
		});
		if (bgCode !== GHOSTTY_SUCCESS) {
			e.ghostty_terminal_free(terminal);
			return err(new VtCallFailed('ghostty_terminal_set(COLOR_BACKGROUND)', bgCode));
		}

		// kitty_graphics.h: nonzero storage enables direct RGB/RGBA KIP.
		const imageCode = vt.withScratch(8, (ptr) => {
			vt.view().setBigUint64(ptr, 64n * 1024n * 1024n, true);
			return e.ghostty_terminal_set(terminal, TERMINAL_OPTION_KITTY_IMAGE_STORAGE_LIMIT, ptr);
		});
		if (imageCode !== GHOSTTY_SUCCESS) {
			e.ghostty_terminal_free(terminal);
			return err(new VtCallFailed('ghostty_terminal_set(KITTY_IMAGE_STORAGE_LIMIT)', imageCode));
		}

		const rsSlot = e.ghostty_wasm_alloc_opaque();
		const rsCode = e.ghostty_render_state_new(0, rsSlot);
		if (rsCode !== GHOSTTY_SUCCESS) {
			e.ghostty_wasm_free_opaque(rsSlot);
			e.ghostty_terminal_free(terminal);
			return err(new VtCallFailed('ghostty_render_state_new', rsCode));
		}
		const renderState = vt.readPointer(rsSlot);
		e.ghostty_wasm_free_opaque(rsSlot);

		const iterSlot = e.ghostty_wasm_alloc_opaque();
		const iterCode = e.ghostty_render_state_row_iterator_new(0, iterSlot);
		if (iterCode !== GHOSTTY_SUCCESS) {
			e.ghostty_wasm_free_opaque(iterSlot);
			e.ghostty_render_state_free(renderState);
			e.ghostty_terminal_free(terminal);
			return err(new VtCallFailed('ghostty_render_state_row_iterator_new', iterCode));
		}

		const cellsSlot = e.ghostty_wasm_alloc_opaque();
		const cellsCode = e.ghostty_render_state_row_cells_new(0, cellsSlot);
		if (cellsCode !== GHOSTTY_SUCCESS) {
			e.ghostty_wasm_free_opaque(cellsSlot);
			e.ghostty_render_state_row_iterator_free(vt.readPointer(iterSlot));
			e.ghostty_wasm_free_opaque(iterSlot);
			e.ghostty_render_state_free(renderState);
			e.ghostty_terminal_free(terminal);
			return err(new VtCallFailed('ghostty_render_state_row_cells_new', cellsCode));
		}

		const styleSize = vt.structSize('GhosttyStyle');
		const bufferSize = vt.structSize('GhosttyBuffer');
		const pointSize = vt.structSize('GhosttyPoint');
		const gridRefSize = vt.structSize('GhosttyGridRef');
		const scratchSize = 8;

		return ok(
			new VtTerminal(
				vt,
				terminal,
				renderState,
				iterSlot,
				cellsSlot,
				e.ghostty_wasm_alloc(scratchSize),
				scratchSize,
				e.ghostty_wasm_alloc(styleSize),
				styleSize,
				e.ghostty_wasm_alloc(bufferSize),
				bufferSize,
				e.ghostty_wasm_alloc(GRAPHEME_CAP),
				e.ghostty_wasm_alloc(pointSize),
				pointSize,
				e.ghostty_wasm_alloc(gridRefSize),
				gridRefSize,
				e.ghostty_wasm_alloc(HYPERLINK_CAP),
				vt.fieldOffset('GhosttyStyle', 'flags'),
				{
					ptr: vt.fieldOffset('GhosttyBuffer', 'ptr'),
					cap: vt.fieldOffset('GhosttyBuffer', 'cap'),
					len: vt.fieldOffset('GhosttyBuffer', 'len')
				},
				{
					tag: vt.fieldOffset('GhosttyPoint', 'tag'),
					value: vt.fieldOffset('GhosttyPoint', 'value'),
					coordinateX: vt.fieldOffset('GhosttyPointCoordinate', 'x'),
					coordinateY: vt.fieldOffset('GhosttyPointCoordinate', 'y')
				}
			)
		);
	}

	/** Feed VT bytes. Sequence processing happens synchronously. */
	write(bytes: Uint8Array): void {
		if (this.disposed || bytes.length === 0) return;
		this.vt.withBytes(bytes, (ptr, len) => {
			this.vt.exports.ghostty_terminal_vt_write(this.terminal, ptr, len);
		});
	}

	writeText(text: string): void {
		this.write(new TextEncoder().encode(text));
	}

	resize(
		cols: number,
		rows: number,
		cellWidthPx: number,
		cellHeightPx: number
	): Result<void, VtCallFailed> {
		const code = this.vt.exports.ghostty_terminal_resize(
			this.terminal,
			cols,
			rows,
			cellWidthPx,
			cellHeightPx
		);
		return this.vt.check('ghostty_terminal_resize', code);
	}

	private readU32(): number {
		return this.vt.view().getUint32(this.scratchPtr, true);
	}

	private readBool(): boolean {
		return this.vt.view().getUint8(this.scratchPtr) !== 0;
	}

	private stateGet(data: number): number {
		this.vt.bytes(this.scratchPtr, this.scratchSize).fill(0);
		return this.vt.exports.ghostty_render_state_get(this.renderState, data, this.scratchPtr);
	}

	private readColor(data: number): Rgb | null {
		this.vt.bytes(this.scratchPtr, this.scratchSize).fill(0);
		const code = this.vt.exports.ghostty_render_state_get(
			this.renderState,
			data,
			this.scratchPtr
		);
		if (code !== GHOSTTY_SUCCESS) return null;
		const b = this.vt.bytes(this.scratchPtr, 3);
		return { r: b[0], g: b[1], b: b[2] };
	}

	private cellColor(cells: number, data: number): Rgb | null {
		this.vt.bytes(this.scratchPtr, this.scratchSize).fill(0);
		const code = this.vt.exports.ghostty_render_state_row_cells_get(
			cells,
			data,
			this.scratchPtr
		);
		// INVALID_VALUE means "no explicit color"; the caller substitutes the
		// terminal default rather than treating it as a failure.
		if (code !== GHOSTTY_SUCCESS) return null;
		const b = this.vt.bytes(this.scratchPtr, 3);
		return { r: b[0], g: b[1], b: b[2] };
	}

	/** Read the current cell's grapheme cluster as UTF-8. */
	private cellText(cells: number): string {
		const view = this.vt.view();
		this.vt.bytes(this.bufferPtr, this.bufferSize).fill(0);
		view.setUint32(this.bufferPtr + this.bufferOffsets.ptr, this.textPtr, true);
		view.setUint32(this.bufferPtr + this.bufferOffsets.cap, GRAPHEME_CAP, true);

		const code = this.vt.exports.ghostty_render_state_row_cells_get(
			cells,
			CELLS_DATA_GRAPHEMES_UTF8,
			this.bufferPtr
		);
		if (code !== GHOSTTY_SUCCESS) return ' ';

		const len = this.vt.view().getUint32(this.bufferPtr + this.bufferOffsets.len, true);
		if (len === 0) return ' ';
		return new TextDecoder().decode(this.vt.bytes(this.textPtr, len));
	}

	private cellStyle(cells: number): Omit<RunStyle, 'fg' | 'bg' | 'uri'> {
		// GhosttyStyle has a fixed layout, with attributes packed into a uint16.
		this.vt.bytes(this.stylePtr, this.styleSize).fill(0);

		const code = this.vt.exports.ghostty_render_state_row_cells_get(
			cells,
			CELLS_DATA_STYLE,
			this.stylePtr
		);
		if (code !== GHOSTTY_SUCCESS) {
			return { bold: false, italic: false, underline: false, inverse: false };
		}

		const flags = this.vt.view().getUint16(this.stylePtr + this.styleFlagsOffset, true);
		return {
			bold: (flags & (1 << 0)) !== 0,
			italic: (flags & (1 << 1)) !== 0,
			inverse: (flags & (1 << 4)) !== 0,
			underline: (flags & (0x7 << 8)) !== 0
		};
	}

	private rowHasHyperlink(iterator: number): boolean {
		this.vt.bytes(this.scratchPtr, this.scratchSize).fill(0);
		const rawCode = this.vt.exports.ghostty_render_state_row_get(
			iterator,
			ROW_DATA_RAW,
			this.scratchPtr
		);
		if (rawCode !== GHOSTTY_SUCCESS) return false;

		const row = this.vt.view().getBigUint64(this.scratchPtr, true);
		this.vt.bytes(this.scratchPtr, this.scratchSize).fill(0);
		const code = this.vt.exports.ghostty_row_get(
			row,
			ROW_DATA_HAS_HYPERLINK,
			this.scratchPtr
		);
		return code === GHOSTTY_SUCCESS && this.readBool();
	}

	private cellHasHyperlink(cells: number): boolean {
		this.vt.bytes(this.scratchPtr, this.scratchSize).fill(0);
		const rawCode = this.vt.exports.ghostty_render_state_row_cells_get(
			cells,
			CELLS_DATA_RAW,
			this.scratchPtr
		);
		if (rawCode !== GHOSTTY_SUCCESS) return false;

		const cell = this.vt.view().getBigUint64(this.scratchPtr, true);
		this.vt.bytes(this.scratchPtr, this.scratchSize).fill(0);
		const code = this.vt.exports.ghostty_cell_get(
			cell,
			CELL_DATA_HAS_HYPERLINK,
			this.scratchPtr
		);
		return code === GHOSTTY_SUCCESS && this.readBool();
	}

	private hyperlinkUri(x: number, y: number): string | null {
		const view = this.vt.view();
		this.vt.bytes(this.pointPtr, this.pointSize).fill(0);
		view.setUint32(this.pointPtr + this.pointOffsets.tag, POINT_TAG_VIEWPORT, true);
		view.setUint16(
			this.pointPtr + this.pointOffsets.value + this.pointOffsets.coordinateX,
			x,
			true
		);
		view.setUint32(
			this.pointPtr + this.pointOffsets.value + this.pointOffsets.coordinateY,
			y,
			true
		);

		this.vt.bytes(this.gridRefPtr, this.gridRefSize).fill(0);
		const refCode = this.vt.exports.ghostty_terminal_grid_ref(
			this.terminal,
			this.pointPtr,
			this.gridRefPtr
		);
		if (refCode !== GHOSTTY_SUCCESS) return null;

		this.vt.bytes(this.scratchPtr, this.scratchSize).fill(0);
		const uriCode = this.vt.exports.ghostty_grid_ref_hyperlink_uri(
			this.gridRefPtr,
			this.hyperlinkPtr,
			HYPERLINK_CAP,
			this.scratchPtr
		);
		if (uriCode !== GHOSTTY_SUCCESS) return null;

		const length = this.vt.view().getUint32(this.scratchPtr, true);
		if (length === 0) return null;
		return new TextDecoder().decode(this.vt.bytes(this.hyperlinkPtr, length));
	}

	/**
	 * Refresh from the terminal and read the grid.
	 *
	 * Clears both the per-row and global dirty flags before returning; `update`
	 * only ever sets them, so a renderer that does not clear will repaint
	 * forever.
	 */
	snapshot(): Result<GridSnapshot, VtCallFailed> {
		const e = this.vt.exports;

		const updateCode = e.ghostty_render_state_update(this.renderState, this.terminal);
		if (updateCode !== GHOSTTY_SUCCESS) {
			return err(new VtCallFailed('ghostty_render_state_update', updateCode));
		}

		const dirtyCode = this.stateGet(DATA_DIRTY);
		if (dirtyCode !== GHOSTTY_SUCCESS) {
			return err(new VtCallFailed('ghostty_render_state_get(DIRTY)', dirtyCode));
		}
		const dirtyRaw = this.readU32();
		const dirty: Dirty = dirtyRaw === 0 ? 'none' : dirtyRaw === 1 ? 'partial' : 'full';

		const colsCode = this.stateGet(DATA_COLS);
		if (colsCode !== GHOSTTY_SUCCESS) {
			return err(new VtCallFailed('ghostty_render_state_get(COLS)', colsCode));
		}
		const cols = this.readU32();

		const rowsCode = this.stateGet(DATA_ROWS);
		if (rowsCode !== GHOSTTY_SUCCESS) {
			return err(new VtCallFailed('ghostty_render_state_get(ROWS)', rowsCode));
		}
		const rows = this.readU32();

		const foreground = this.readColor(DATA_COLOR_FOREGROUND) ?? GHOSTTY_DEFAULT_FOREGROUND;
		const background = this.readColor(DATA_COLOR_BACKGROUND) ?? GHOSTTY_DEFAULT_BACKGROUND;

		const cursor = this.readCursor();

		const bindCode = e.ghostty_render_state_get(
			this.renderState,
			DATA_ROW_ITERATOR,
			this.iterSlot
		);
		if (bindCode !== GHOSTTY_SUCCESS) {
			return err(new VtCallFailed('ghostty_render_state_get(ROW_ITERATOR)', bindCode));
		}
		const iter = this.vt.readPointer(this.iterSlot);

		const lines: GridRow[] = [];
		let y = 0;

		while (e.ghostty_render_state_row_iterator_next(iter) !== 0) {
			this.vt.bytes(this.scratchPtr, this.scratchSize).fill(0);
			e.ghostty_render_state_row_get(iter, ROW_DATA_DIRTY, this.scratchPtr);
			const rowDirty = this.readBool();
			const rowHasHyperlink = this.rowHasHyperlink(iter);

			const cellsCode = e.ghostty_render_state_row_get(
				iter,
				ROW_DATA_CELLS,
				this.cellsSlot
			);
			if (cellsCode !== GHOSTTY_SUCCESS) {
				return err(new VtCallFailed('ghostty_render_state_row_get(CELLS)', cellsCode));
			}

			lines.push({
				y,
				dirty: rowDirty,
				runs: this.readRuns(this.vt.readPointer(this.cellsSlot), y, rowHasHyperlink)
			});

			// Clear the row's dirty flag now that it has been read.
			this.vt.bytes(this.scratchPtr, this.scratchSize).fill(0);
			e.ghostty_render_state_row_set(iter, ROW_OPTION_DIRTY, this.scratchPtr);

			y++;
		}

		// Clear the global dirty flag for the next frame.
		this.vt.bytes(this.scratchPtr, this.scratchSize).fill(0);
		e.ghostty_render_state_set(this.renderState, OPTION_DIRTY, this.scratchPtr);

		const images = this.readImages();
		return ok({
			cols,
			rows,
			dirty,
			foreground,
			background,
			cursor,
			lines,
			images
		});
	}

	private readImages(): readonly ImagePlacement[] {
		const vt = this.vt;
		const e = vt.exports;
		const placements: ImagePlacement[] = [];
		const visible = new Set<number>();
		const infoType = 'GhosttyKittyGraphicsPlacementRenderInfo';
		vt.withOpaqueOut((slot) => {
			if (e.ghostty_terminal_get(this.terminal, 30, slot) !== GHOSTTY_SUCCESS) return;
			const graphics = vt.readPointer(slot);
			if (e.ghostty_kitty_graphics_placement_iterator_new(0, slot) !== GHOSTTY_SUCCESS) return;
			const iterator = vt.readPointer(slot);
			try {
				if (e.ghostty_kitty_graphics_get(graphics, 1, slot) !== GHOSTTY_SUCCESS) return;
				vt.withScratch(vt.structSize(infoType), (info) => {
					const field = (name: string) => info + vt.fieldOffset(infoType, name);
					const u32 = (name: string) => vt.view().getUint32(field(name), true);
					const placementValue = (key: number) => {
						e.ghostty_kitty_graphics_placement_get(iterator, key, this.scratchPtr);
						return this.readU32();
					};
					while (e.ghostty_kitty_graphics_placement_next(iterator)) {
						const id = placementValue(1) >>> 0;
						const handle = e.ghostty_kitty_graphics_image(graphics, id);
						if (!handle) continue;
						vt.view().setUint32(field('size'), vt.structSize(infoType), true);
						if (
							e.ghostty_kitty_graphics_placement_render_info(
								iterator,
								handle,
								this.terminal,
								info
							) !== GHOSTTY_SUCCESS
						)
							continue;
						if (!vt.view().getUint8(field('viewport_visible'))) continue;
						const imageValue = (key: number) => {
							e.ghostty_kitty_graphics_image_get(handle, key, this.scratchPtr);
							return this.readU32();
						};
						e.ghostty_kitty_graphics_image_get(handle, 9, this.scratchPtr);
						const generation = vt.view().getBigUint64(this.scratchPtr, true);
						let image = this.images.get(id);
						if (!image || image.generation !== generation) {
							if (
								e.ghostty_kitty_graphics_image_get(handle, 7, this.scratchPtr) !== GHOSTTY_SUCCESS
							)
								continue;
							const ptr = this.readU32();
							const length = imageValue(8);
							image = {
								id,
								generation,
								width: imageValue(3),
								height: imageValue(4),
								format: imageValue(5),
								pixels: vt.bytes(ptr, length).slice()
							};
							this.images.set(id, image);
						}
						visible.add(id);
						placements.push({
							image,
							column: vt.view().getInt32(field('viewport_col'), true),
							row: vt.view().getInt32(field('viewport_row'), true),
							xOffset: placementValue(4),
							yOffset: placementValue(5),
							width: u32('pixel_width'),
							height: u32('pixel_height'),
							sourceX: u32('source_x'),
							sourceY: u32('source_y'),
							sourceWidth: u32('source_width'),
							sourceHeight: u32('source_height'),
							z: placementValue(12) | 0
						});
					}
				});
			} finally {
				e.ghostty_kitty_graphics_placement_iterator_free(iterator);
			}
		});
		for (const id of this.images.keys()) if (!visible.has(id)) this.images.delete(id);
		return placements.sort((a, b) => a.z - b.z || a.image.id - b.image.id);
	}

	private readCursor(): Cursor | null {
		if (this.stateGet(DATA_CURSOR_VISIBLE) !== GHOSTTY_SUCCESS || !this.readBool()) {
			return null;
		}
		if (
			this.stateGet(DATA_CURSOR_VIEWPORT_HAS_VALUE) !== GHOSTTY_SUCCESS ||
			!this.readBool()
		) {
			return null;
		}

		if (this.stateGet(DATA_CURSOR_VIEWPORT_X) !== GHOSTTY_SUCCESS) return null;
		const x = this.readU32();
		if (this.stateGet(DATA_CURSOR_VIEWPORT_Y) !== GHOSTTY_SUCCESS) return null;
		const y = this.readU32();

		const shape =
			this.stateGet(DATA_CURSOR_VISUAL_STYLE) === GHOSTTY_SUCCESS
				? (CURSOR_SHAPES[this.readU32()] ?? 'block')
				: 'block';

		return { x, y, shape };
	}

	/**
	 * Coalesce a row's cells into runs sharing identical attributes.
	 *
	 * Text accumulates into a local and one object is built per run rather than
	 * per cell — a full 100x30 repaint walks 3000 cells, so per-cell allocation
	 * shows up.
	 */
	private readRuns(cells: number, y: number, rowHasHyperlink: boolean): readonly CellRun[] {
		const e = this.vt.exports;
		const runs: CellRun[] = [];

		let style: RunStyle | null = null;
		let startX = 0;
		let text = '';
		let x = 0;

		const flush = (): void => {
			if (style === null || text.length === 0) return;
			runs.push({
				x: startX,
				text,
				fg: style.fg,
				bg: style.bg,
				bold: style.bold,
				italic: style.italic,
				underline: style.underline,
				inverse: style.inverse,
				uri: style.uri
			});
		};

		while (e.ghostty_render_state_row_cells_next(cells) !== 0) {
			const cellText = this.cellText(cells);

			this.vt.bytes(this.scratchPtr, this.scratchSize).fill(0);
			e.ghostty_render_state_row_cells_get(cells, CELLS_DATA_HAS_STYLING, this.scratchPtr);
			const hasStyling = this.readBool();

			const attrs = hasStyling
				? this.cellStyle(cells)
				: { bold: false, italic: false, underline: false, inverse: false };

			const cellStyle: RunStyle = {
				bold: attrs.bold,
				italic: attrs.italic,
				underline: attrs.underline,
				inverse: attrs.inverse,
				fg: hasStyling ? this.cellColor(cells, CELLS_DATA_FG_COLOR) : null,
				bg: hasStyling ? this.cellColor(cells, CELLS_DATA_BG_COLOR) : null,
				uri:
					rowHasHyperlink && this.cellHasHyperlink(cells) ? this.hyperlinkUri(x, y) : null
			};

			if (style !== null && sameStyle(style, cellStyle)) {
				text += cellText;
			} else {
				flush();
				style = cellStyle;
				startX = x;
				text = cellText;
			}

			x++;
		}

		flush();
		return runs;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;

		const e = this.vt.exports;
		e.ghostty_render_state_row_cells_free(this.vt.readPointer(this.cellsSlot));
		e.ghostty_render_state_row_iterator_free(this.vt.readPointer(this.iterSlot));
		e.ghostty_wasm_free_opaque(this.cellsSlot);
		e.ghostty_wasm_free_opaque(this.iterSlot);
		e.ghostty_wasm_free(this.hyperlinkPtr, HYPERLINK_CAP);
		e.ghostty_wasm_free(this.gridRefPtr, this.gridRefSize);
		e.ghostty_wasm_free(this.pointPtr, this.pointSize);
		e.ghostty_wasm_free(this.textPtr, GRAPHEME_CAP);
		e.ghostty_wasm_free(this.bufferPtr, this.bufferSize);
		e.ghostty_wasm_free(this.stylePtr, this.styleSize);
		e.ghostty_wasm_free(this.scratchPtr, this.scratchSize);
		e.ghostty_render_state_free(this.renderState);
		e.ghostty_terminal_free(this.terminal);
	}
}

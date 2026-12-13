import * as fs from "node:fs";
import * as path from "node:path";

export interface AtomicWriteOptions {
	readonly mode?: number;
	readonly dirMode?: number;
}

let tempCounter = 0;

function hasErrnoCode(err: unknown, code: string): boolean {
	return typeof err === "object" && err !== null && "code" in err && err.code === code;
}

function resolveWriteTarget(file: string): string {
	try {
		return fs.realpathSync(file);
	} catch (err) {
		if (!hasErrnoCode(err, "ENOENT")) throw err;
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		if (stat?.isSymbolicLink()) {
			return path.resolve(path.dirname(file), fs.readlinkSync(file));
		}
		return file;
	}
}

export function writeTextAtomic(file: string, content: string, opts: AtomicWriteOptions = {}): void {
	const target = resolveWriteTarget(file);
	fs.mkdirSync(path.dirname(target), { recursive: true, mode: opts.dirMode });
	tempCounter += 1;
	const tmp = `${target}.${process.pid}.${tempCounter}.tmp`;
	const mode = opts.mode ?? 0o600;
	try {
		fs.writeFileSync(tmp, content, { mode });
		fs.renameSync(tmp, target);
	} catch (err) {
		try {
			fs.unlinkSync(tmp);
		} catch {}
		throw err;
	}
}

export function writeJsonAtomic(file: string, value: unknown, opts: AtomicWriteOptions = {}): void {
	writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`, opts);
}

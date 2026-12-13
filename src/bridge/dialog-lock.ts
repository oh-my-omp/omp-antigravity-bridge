const DIALOG_LOCK = Symbol.for("omp-antigravity-bridge.dialog-lock");

interface DialogQueue {
	tail: Promise<void>;
}

function isDialogQueue(value: unknown): value is DialogQueue {
	if (typeof value !== "object" || value === null || !("tail" in value)) return false;
	return value.tail instanceof Promise;
}

function dialogQueue(): DialogQueue {
	const existing: unknown = Reflect.get(globalThis, DIALOG_LOCK);
	if (isDialogQueue(existing)) return existing;
	const created: DialogQueue = { tail: Promise.resolve() };
	Reflect.set(globalThis, DIALOG_LOCK, created);
	return created;
}

export async function withDialogLock<T>(fn: () => Promise<T>): Promise<T> {
	const queue = dialogQueue();
	const prev = queue.tail;
	let release: () => void = () => {};
	queue.tail = new Promise<void>((resolve) => {
		release = resolve;
	});
	await prev;
	try {
		return await fn();
	} finally {
		release();
	}
}

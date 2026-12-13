import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BridgeLogFn } from "../contracts.ts";
import {
	type AgyVersionCheck,
	agyAuthInstructions,
	checkAgyVersion,
	isAgyInstalled,
	MIN_AGY_ACP_VERSION,
	resolveAgyBinary,
} from "./agy-cli.ts";

export interface AuthMetadataOptions {
	readonly home?: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly platform?: NodeJS.Platform;
}

export interface AgyInstallCommand {
	readonly command: string;
	readonly args: readonly string[];
}

export type AgyInstallRunner = (
	command: AgyInstallCommand,
	timeoutMs: number,
) => Promise<{ readonly code: number | null; readonly output: string }>;

export interface RunAgyInstallerOptions {
	readonly platform?: NodeJS.Platform;
	readonly binary?: string;
	readonly run?: AgyInstallRunner;
	readonly verify?: () => boolean | Promise<boolean>;
	readonly timeoutMs?: number;
}

export type AgyInstallResult = { readonly ok: true; readonly output: string } | { readonly ok: false; readonly error: string };

export interface AgySetupUi {
	readonly confirm?: (title: string, body: string) => Promise<boolean>;
	readonly select?: (title: string, options: readonly string[]) => Promise<string | undefined>;
	readonly notify: (message: string, level: "info" | "warning" | "error") => void;
	readonly setStatus?: (id: string, text?: string) => void;
}

export interface AgySetupCheckerDeps {
	readonly binary?: string;
	readonly binaryOverride?: string;
	readonly floor?: string;
	readonly home?: string;
	readonly hasUI?: boolean;
	readonly ui?: AgySetupUi;
	readonly withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
	readonly log?: BridgeLogFn;
	readonly checkInstalled?: (binary: string) => Promise<boolean>;
	readonly checkVersion?: (binary: string, floor: string) => Promise<AgyVersionCheck>;
	readonly hasAuthMetadata?: (home?: string) => boolean;
	readonly runInstaller?: (opts: RunAgyInstallerOptions) => Promise<AgyInstallResult>;
}

export type AgySetupStatus =
	"ok" | "installed" | "missing_declined" | "missing_headless" | "missing_override" | "install_failed" | "outdated" | "auth_hint";

export interface AgySetupCheckResult {
	readonly status: AgySetupStatus;
	readonly version?: string;
	readonly message?: string;
}

const DEFAULT_INSTALL_TIMEOUT_MS = 10 * 60_000;
const INSTALL_OPTION_LABEL = "Install Antigravity CLI now";
const SKIP_OPTION_LABEL = "Skip for now";

export function resolveAntigravityUserConfigDir(
	platform: NodeJS.Platform = process.platform,
	home: string = os.homedir(),
	env: Readonly<Record<string, string | undefined>> = process.env,
): string {
	if (platform === "win32") {
		const appData = env.APPDATA?.trim();
		return appData ? path.resolve(appData) : path.join(home, "AppData", "Roaming");
	}
	if (platform === "darwin") return path.join(home, "Library", "Application Support");
	const xdg = env.XDG_CONFIG_HOME?.trim();
	return xdg ? path.resolve(xdg) : path.join(home, ".config");
}

export function antigravityAuthMetadataPaths(options: AuthMetadataOptions = {}): string[] {
	const home = options.home ?? os.homedir();
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const gemini = path.join(home, ".gemini");
	const appData = path.join(gemini, "antigravity-cli");
	const userConfig = resolveAntigravityUserConfigDir(platform, home, env);
	return [
		path.join(gemini, "jetski-standalone-oauth-token"),
		path.join(gemini, "oauth_creds.json"),
		path.join(gemini, "google_accounts.json"),
		path.join(appData, "antigravity-oauth-token"),
		path.join(userConfig, "antigravity", "credential-user-scope"),
	];
}

export function hasAntigravityAuthMetadata(
	home?: string,
	opts?: { readonly env?: Readonly<Record<string, string | undefined>>; readonly platform?: NodeJS.Platform },
): boolean {
	return antigravityAuthMetadataPaths({ home, env: opts?.env, platform: opts?.platform }).some((file) => {
		try {
			return fs.statSync(file).isFile();
		} catch {
			return false;
		}
	});
}

export function agyInstallCommand(platform: NodeJS.Platform = process.platform): AgyInstallCommand {
	if (platform === "win32") {
		return {
			command: "powershell.exe",
			args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://antigravity.google/cli/install.ps1 | iex"],
		};
	}
	return {
		command: "bash",
		args: ["-c", 't=$(mktemp) && trap \'rm -f "$t"\' EXIT && curl -fsSL https://antigravity.google/cli/install.sh -o "$t" && bash "$t"'],
	};
}

export function agyMissingMessage(binaryOverride?: string): string {
	const trimmed = binaryOverride?.trim();
	if (trimmed) {
		return `Configured agy binary "${trimmed}" was not found or is not executable. Fix or unset AGY_BIN / plugin binary setting.`;
	}
	const installHint =
		process.platform === "win32"
			? "irm https://antigravity.google/cli/install.ps1 | iex"
			: "curl -fsSL https://antigravity.google/cli/install.sh | bash";
	return `Antigravity CLI (agy) is not installed. Install it with \`${installHint}\` and run \`agy login\`.`;
}

export function agyUpdateMessage(foundVersion: string, floor: string = MIN_AGY_ACP_VERSION): string {
	return `Antigravity CLI ${foundVersion} is older than the minimum supported version ${floor}. Re-run the official installer to upgrade agy.`;
}

const defaultInstallRunner: AgyInstallRunner = ({ command, args }, timeoutMs) =>
	new Promise((resolve, reject) => {
		const child = spawn(command, [...args], {
			stdio: ["ignore", "pipe", "pipe"],
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		let output = "";
		let settled = false;
		const append = (chunk: Buffer): void => {
			output = (output + chunk.toString("utf8")).slice(-64_000);
		};
		const fail = (err: Error): void => {
			if (settled) return;
			settled = true;
			clearTimeout(watchdog);
			reject(err);
		};
		child.stdout?.on("data", append);
		child.stderr?.on("data", append);
		child.on("error", fail);
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(watchdog);
			resolve({ code, output: output.trim() });
		});
		const watchdog = setTimeout(() => {
			try {
				if (child.pid !== undefined && process.platform === "win32") {
					const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
					killer.on("error", () => {});
					killer.unref();
				} else if (child.pid !== undefined) {
					process.kill(-child.pid, "SIGKILL");
				} else {
					child.kill("SIGKILL");
				}
			} catch {}
			fail(new Error(`Antigravity CLI installer exceeded ${Math.round(timeoutMs / 1000)}s`));
		}, timeoutMs);
	});

export async function runAgyOfficialInstaller(opts: RunAgyInstallerOptions = {}): Promise<AgyInstallResult> {
	try {
		const runner = opts.run ?? defaultInstallRunner;
		const spec = agyInstallCommand(opts.platform);
		const result = await runner(spec, opts.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS);
		if (result.code !== 0) {
			return { ok: false, error: result.output || `installer exited with code ${result.code ?? "unknown"}` };
		}
		const binary = resolveAgyBinary(opts.binary);
		const verify = opts.verify ?? (() => isAgyInstalled(binary));
		if (!(await verify())) {
			const tail = result.output.split("\n").slice(-3).join("\n").trim();
			return {
				ok: false,
				error: `installer finished, but agy is not available in this process; set AGY_BIN or update PATH${tail ? `\n${tail}` : ""}`,
			};
		}
		return { ok: true, output: result.output };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

function toastError(error: string): string {
	const tail = error.split("\n").slice(-5).join("\n");
	return tail.length > 600 ? tail.slice(-600) : tail;
}

async function promptInstallApproval(ui: AgySetupUi, command: string): Promise<boolean> {
	const body = `The Antigravity bridge requires the agy CLI. Run Google's official installer now?\n\n${command}`;
	if (ui.confirm) {
		return ui.confirm("Antigravity CLI required", body);
	}
	if (ui.select) {
		const choice = await ui.select(`Antigravity CLI required — ${command}`, [INSTALL_OPTION_LABEL, SKIP_OPTION_LABEL]);
		return choice === INSTALL_OPTION_LABEL;
	}
	return false;
}

export function createAgySetupChecker(deps: AgySetupCheckerDeps): () => Promise<AgySetupCheckResult> {
	let cachedResult: AgySetupCheckResult | undefined;
	let inFlight: Promise<AgySetupCheckResult> | null = null;
	const log: BridgeLogFn = deps.log ?? (() => {});
	const checkInstalled = deps.checkInstalled ?? isAgyInstalled;
	const checkVersion = deps.checkVersion ?? checkAgyVersion;
	const checkAuth = deps.hasAuthMetadata ?? ((home?: string) => hasAntigravityAuthMetadata(home));
	const runInstaller = deps.runInstaller ?? runAgyOfficialInstaller;
	const floor = deps.floor ?? MIN_AGY_ACP_VERSION;
	const hasUI = deps.hasUI ?? Boolean(deps.ui);

	const safeNotify = (message: string, level: "info" | "warning" | "error"): void => {
		if (!hasUI || !deps.ui) return;
		try {
			deps.ui.notify(message, level);
		} catch (err) {
			log("agy.setup.notify_error", { error: String(err) }, "warn");
		}
	};

	const safeStatus = (text?: string): void => {
		if (!hasUI || !deps.ui?.setStatus) return;
		try {
			deps.ui.setStatus("agy-install", text);
		} catch {}
	};

	const runCheck = async (): Promise<AgySetupCheckResult> => {
		const override = deps.binaryOverride?.trim() || undefined;
		const binary = resolveAgyBinary(deps.binary ?? override);
		const installed = await checkInstalled(binary);

		if (!installed) {
			if (override) {
				const message = agyMissingMessage(override);
				log("agy.setup.missing_override", { binary: override }, "warn");
				safeNotify(message, "warning");
				return { status: "missing_override", message };
			}
			if (!hasUI || !deps.ui) {
				const message = agyMissingMessage();
				log("agy.setup.missing", { binary, message }, "warn");
				return { status: "missing_headless", message };
			}
			const ui = deps.ui;
			const spec = agyInstallCommand();
			const command = [spec.command, ...spec.args].join(" ");
			const ask = (): Promise<boolean> => promptInstallApproval(ui, command);
			const approved = deps.withLock ? await deps.withLock(ask) : await ask();
			if (!approved) {
				const message = agyMissingMessage();
				safeNotify(message, "warning");
				return { status: "missing_declined", message };
			}
			safeStatus("Installing Antigravity CLI…");
			try {
				const installResult = await runInstaller({ binary });
				if (!installResult.ok) {
					log("agy.setup.install_failed", { error: installResult.error }, "error");
					safeNotify(`Antigravity CLI installation failed: ${toastError(installResult.error)}`, "warning");
					return { status: "install_failed", message: installResult.error };
				}
				const message = `Antigravity CLI installed. ${agyAuthInstructions(binary)}`;
				log("agy.setup.installed", { binary }, "info");
				safeNotify(message, "info");
				return { status: "installed", message };
			} finally {
				safeStatus(undefined);
			}
		}

		const ver = await checkVersion(binary, floor);
		if (ver.status === "unsupported") {
			const found = ver.version ?? ver.raw;
			const message = agyUpdateMessage(found, floor);
			log("agy.setup.outdated", { found, floor }, "warn");
			safeNotify(message, "warning");
			return { status: "outdated", version: ver.version, message };
		}

		if (!checkAuth(deps.home)) {
			const message = agyAuthInstructions(binary);
			log("agy.setup.auth_hint", { binary }, "info");
			safeNotify(message, "info");
			return { status: "auth_hint", version: ver.version, message };
		}

		return { status: "ok", version: ver.version };
	};

	return () => {
		if (cachedResult !== undefined) return Promise.resolve(cachedResult);
		if (inFlight !== null) return inFlight;
		inFlight = runCheck()
			.then((result) => {
				cachedResult = result;
				return result;
			})
			.finally(() => {
				inFlight = null;
			});
		return inFlight;
	};
}

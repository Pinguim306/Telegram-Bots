import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { release } from 'node:os';
import type { Logger } from './log.js';

/**
 * Abre a janela do alerta na tela. No Windows (direto ou pelo WSL) usa o Edge em
 * modo aplicativo, sem abas nem barra de endereço, toca um som e traz para a
 * frente. O comando só recebe números: nada do token chega ao terminal.
 */

export interface PopupCommand {
  file: string;
  args: string[];
}

const POWERSHELL_IN_WSL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';

export function isWsl(env: NodeJS.ProcessEnv = process.env, kernel = release()): boolean {
  return Boolean(env.WSL_DISTRO_NAME) || /microsoft/i.test(kernel);
}

/** Começo do título da janela: é por ele que o Windows a encontra para trazer à frente. */
export const windowTitle = (id: number): string => `ALERTA ${id} -`;

export function windowsScript(port: number, id: number): string {
  const url = `http://localhost:${port}/alerta/${id}`;
  return [
    `$u = '${url}'`,
    '[System.Media.SystemSounds]::Exclamation.Play()',
    // Sem aspas duplas: elas se perderiam na passagem do WSL para o Windows.
    "try { Start-Process msedge -ArgumentList ('--app=' + $u), '--window-size=580,860' -ErrorAction Stop } catch { Start-Process $u }",
    '$w = New-Object -ComObject WScript.Shell',
    `for ($i = 0; $i -lt 25; $i++) { Start-Sleep -Milliseconds 300; if ($w.AppActivate('${windowTitle(id)}')) { break } }`,
  ].join('; ');
}

export function popupCommand(
  port: number,
  id: number,
  where: { platform: NodeJS.Platform; wsl: boolean; powershell?: string },
): PopupCommand {
  if (!Number.isInteger(port) || !Number.isInteger(id)) throw new Error('porta ou alerta inválido');
  if (where.wsl || where.platform === 'win32') {
    return {
      file: where.powershell ?? 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', windowsScript(port, id)],
    };
  }
  return { file: where.platform === 'darwin' ? 'open' : 'xdg-open', args: [`http://localhost:${port}/alerta/${id}`] };
}

/** Não espera a janela e nunca derruba o bot: se falhar, o alerta continua no painel. */
export function openPopup(port: number, id: number, log: Logger): void {
  const wsl = process.platform === 'linux' && isWsl();
  const powershell = wsl && existsSync(POWERSHELL_IN_WSL) ? POWERSHELL_IN_WSL : undefined;
  const { file, args } = popupCommand(port, id, { platform: process.platform, wsl, ...(powershell ? { powershell } : {}) });
  const failed = (why: string): void =>
    log.warn({ motivo: why }, `Não consegui abrir a janela — veja o alerta em http://localhost:${port}/alerta/${id}`);
  const child = spawn(file, args, { stdio: 'ignore', detached: true, ...(wsl && existsSync('/mnt/c') ? { cwd: '/mnt/c' } : {}) });
  child.once('error', (err) => failed(err.message));
  child.once('exit', (code) => {
    if (code) failed(`${file} saiu com código ${code}`);
  });
  child.unref();
}

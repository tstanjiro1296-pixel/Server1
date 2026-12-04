import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Docker from 'dockerode';
import { config } from './config.ts';
import { sanitizeSessionId } from './security.ts';

const execFileAsync = promisify(execFile);

export type ResolvedBackendMode = 'docker' | 'local-pty';

export interface BackendCapabilities {
  mode: ResolvedBackendMode;
  dockerAvailable: boolean;
  dockerImage: string;
  kernelRelease: string;
}

let dockerClient: Docker | null = null;
let cachedDockerAvailable: boolean | null = null;
let cachedDockerCliAvailable: boolean | null = null;

function getDockerClient(): Docker {
  if (!dockerClient) {
    dockerClient = new Docker();
  }
  return dockerClient;
}

export async function isDockerEngineAvailable(): Promise<boolean> {
  if (cachedDockerAvailable !== null) {
    return cachedDockerAvailable;
  }
  try {
    const docker = getDockerClient();
    await Promise.race([
      docker.ping(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Docker ping timeout')), 1500)),
    ]);
    cachedDockerAvailable = true;
  } catch {
    cachedDockerAvailable = false;
  }
  return cachedDockerAvailable;
}

export async function isDockerCliAvailable(): Promise<boolean> {
  if (cachedDockerCliAvailable !== null) {
    return cachedDockerCliAvailable;
  }
  try {
    await execFileAsync('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 2000 });
    cachedDockerCliAvailable = true;
  } catch {
    cachedDockerCliAvailable = false;
  }
  return cachedDockerCliAvailable;
}

export async function resolveBackendMode(): Promise<ResolvedBackendMode> {
  if (config.mode === 'local-pty') {
    return 'local-pty';
  }
  const dockerUp = await isDockerEngineAvailable();
  if (config.mode === 'docker') {
    if (!dockerUp) {
      throw new Error(
        'WEBLINUX_MODE=docker is configured, but Docker Engine daemon is unreachable.',
      );
    }
    return 'docker';
  }
  return dockerUp ? 'docker' : 'local-pty';
}

export async function getBackendCapabilities(): Promise<BackendCapabilities> {
  const dockerAvailable = await isDockerEngineAvailable();
  const mode = await resolveBackendMode();
  let kernelRelease = 'Linux';
  try {
    const uname = await execFileAsync('uname', ['-sr'], { timeout: 1000 });
    kernelRelease = uname.stdout.trim();
  } catch {
    // ignore
  }
  return {
    mode,
    dockerAvailable,
    dockerImage: config.dockerImage,
    kernelRelease,
  };
}

let cachedUserNsAvailable: boolean | null = null;

export async function isUserMountNsAvailable(): Promise<boolean> {
  if (cachedUserNsAvailable !== null) {
    return cachedUserNsAvailable;
  }
  try {
    await execFileAsync('unshare', ['-U', '-r', '-m', 'true'], { timeout: 2000 });
    cachedUserNsAvailable = true;
  } catch {
    cachedUserNsAvailable = false;
  }
  return cachedUserNsAvailable;
}

const WEBLINUX_BASHRC_BLOCK_START = '# >>> weblinux >>>';

function buildBashrcBlock(homeDir: string, extraPath: string, extraLdPath: string): string {
  const histPath = path.join(homeDir, '.bash_history');
  return `
# >>> weblinux >>>
if [ -n "$PS1" ] || [[ $- == *i* ]]; then
  export TERM="\${TERM:-xterm-256color}"
  export COLORTERM="\${COLORTERM:-truecolor}"
  export PS1='\\[\\e[1;32m\\]\\u@weblinux\\[\\e[0m\\]:\\[\\e[1;34m\\]\\w\\[\\e[0m\\]\\$ '
  shopt -s checkwinsize histappend 2>/dev/null || true
  export HISTFILE="${histPath}"
  export HISTSIZE=5000
  export HISTFILESIZE=10000
  export HISTCONTROL=ignoreboth
${extraPath ? `  case ":$PATH:" in *":${extraPath}:"*) ;; *) export PATH="${extraPath}:$PATH" ;; esac` : ''}
${extraLdPath ? `  case ":\${LD_LIBRARY_PATH:-}:" in *":${extraLdPath}:"*) ;; *) export LD_LIBRARY_PATH="${extraLdPath}\${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" ;; esac` : ''}
  alias ls='ls --color=auto'
  alias ll='ls -alF'
  alias la='ls -A'
  alias l='ls -CF'
  alias grep='grep --color=auto'
fi
# <<< weblinux <<<
`.trim();
}

function isDirWritable(dir: string): boolean {
  try {
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) return false;
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function ensureWritableDir(dir: string): boolean {
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return isDirWritable(dir);
  } catch {
    return false;
  }
}

export function resolveWritableHomeDir(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (uid === 0 && isDirWritable('/root')) {
    return '/root';
  }

  const osHome = os.homedir();
  if (osHome && osHome !== '/' && ensureWritableDir(osHome)) {
    return osHome;
  }

  if (isDirWritable('/workspace') && ensureWritableDir('/workspace/.home')) {
    return '/workspace/.home';
  }

  if (ensureWritableDir('/tmp/weblinux-home')) {
    return '/tmp/weblinux-home';
  }

  return '/tmp';
}

function writeExecutableScript(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function ensureSudoWrapper(binDir: string): void {
  if (!fs.existsSync('/usr/bin/sudo')) {
    writeExecutableScript(
      path.join(binDir, 'sudo'),
      `#!/usr/bin/env bash
set -e
if [ "$#" -eq 0 ]; then
  echo "usage: sudo [-i|-s] [command ...]" >&2
  exit 1
fi
while [ "$#" -gt 0 ]; do
  case "$1" in
    -i|-s)
      shift
      if [ "$#" -eq 0 ]; then
        exec /bin/bash -i
      fi
      ;;
    -E|-H|-n|-k|-K|-v|-b)
      shift
      ;;
    -u|-g)
      shift 2
      ;;
    --)
      shift
      break
      ;;
    -*)
      shift
      ;;
    *)
      break
      ;;
  esac
done
if [ "$#" -eq 0 ]; then
  exec /bin/bash -i
fi
if [ "$1" = "su" ]; then
  shift
  if [ "$#" -eq 0 ] || [ "$1" = "-" ] || [ "$1" = "root" ]; then
    exec /bin/bash -i
  fi
fi
exec "$@"
`,
    );
  }
}

function prepareUserNamespaceRoot(uid: number): {
  nsDir: string;
  enterScriptPath: string;
  extraPath: string;
  extraLdPath: string;
} {
  const nsDir = `/tmp/weblinux-ns-${uid}`;
  const listsPartial = path.join(nsDir, 'lists', 'partial');
  const cachePartial = path.join(nsDir, 'cache', 'archives', 'partial');
  const logDir = path.join(nsDir, 'log');
  const aptConfDir = path.join(nsDir, 'apt-conf');
  const sysrootDir = path.join(nsDir, 'sysroot');
  const debsDir = path.join(nsDir, 'debs');
  const binDir = path.join(nsDir, 'bin');

  for (const dir of [listsPartial, cachePartial, logDir, aptConfDir, sysrootDir, debsDir, binDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  }

  const confMarker = path.join(aptConfDir, '99weblinux');
  if (!fs.existsSync(confMarker)) {
    try {
      const existingConfs = fs.readdirSync('/etc/apt/apt.conf.d');
      for (const file of existingConfs) {
        const src = path.join('/etc/apt/apt.conf.d', file);
        const dst = path.join(aptConfDir, file);
        if (fs.statSync(src).isFile() && !fs.existsSync(dst)) {
          fs.copyFileSync(src, dst);
        }
      }
    } catch {
      // ignore if unreadable
    }
    fs.writeFileSync(confMarker, 'APT::Sandbox::User "root";\n', { mode: 0o644 });
  }

  ensureSudoWrapper(binDir);

  writeExecutableScript(
    path.join(binDir, 'su'),
    `#!/usr/bin/env bash
if [ "$(id -u)" -eq 0 ]; then
  if [ "$#" -eq 0 ] || [ "$1" = "-" ] || [ "$1" = "root" ]; then
    exec /bin/bash -i
  fi
  if [ "$1" = "-c" ] && [ -n "$2" ]; then
    exec /bin/bash -c "$2"
  fi
fi
exec /bin/su "$@"
`,
  );

  const aptWrapper = `#!/usr/bin/env bash
set -e
REAL_BIN="/usr/bin/$(basename "$0")"
NS_DIR="${nsDir}"
SYSROOT="$NS_DIR/sysroot"
DEBS_DIR="$NS_DIR/debs"
INSTALLED_FILE="$NS_DIR/installed.list"

if [ -w /usr ] && [ -w /var/lib/dpkg ]; then
  exec "$REAL_BIN" "$@"
fi

SUBCMD=""
ARGS=("$@")
PKGS=()
HAS_SPECIAL_FLAG=0
for arg in "$@"; do
  case "$arg" in
    -s|--simulate|--dry-run|--print-uris|-d|--download-only|-h|--help|-v|--version)
      HAS_SPECIAL_FLAG=1
      ;;
    -*)
      ;;
    *)
      if [ -z "$SUBCMD" ]; then
        SUBCMD="$arg"
      else
        PKGS+=("$arg")
      fi
      ;;
  esac
done

if [ "$HAS_SPECIAL_FLAG" -eq 1 ]; then
  exec "$REAL_BIN" "$@"
fi

case "$SUBCMD" in
  install)
    if [ "\${#PKGS[@]}" -eq 0 ]; then
      exec "$REAL_BIN" "$@"
    fi
    echo "Reading package lists... Done"
    echo "Building dependency tree... Done"
    echo "Reading state information... Done"
    URIS=$(/usr/bin/apt-get install -y --print-uris -qq "\${PKGS[@]}" | grep -E "^'https?://" | awk '{print $1}' | tr -d "'" || true)
    if [ -z "$URIS" ]; then
      exec /usr/bin/apt-get install "$@"
    fi
    COUNT=0
    for url in $URIS; do
      fname="$(basename "$url")"
      dest="$DEBS_DIR/$fname"
      echo "Get: $url"
      curl -fsSL "$url" -o "$dest"
      echo "Unpacking $fname into $SYSROOT..."
      dpkg-deb -x "$dest" "$SYSROOT"
      COUNT=$((COUNT + 1))
    done
    touch "$INSTALLED_FILE"
    for p in "\${PKGS[@]}"; do
      grep -qxF "$p" "$INSTALLED_FILE" || echo "$p" >> "$INSTALLED_FILE"
    done
    echo "Installed $COUNT package archive(s) into $SYSROOT."
    ;;
  remove|purge)
    if [ "\${#PKGS[@]}" -eq 0 ]; then
      exec "$REAL_BIN" "$@"
    fi
    if [ -f "$INSTALLED_FILE" ]; then
      for p in "\${PKGS[@]}"; do
        grep -vxF "$p" "$INSTALLED_FILE" > "$INSTALLED_FILE.tmp" || true
        mv "$INSTALLED_FILE.tmp" "$INSTALLED_FILE"
      done
    fi
    echo "Removed package tracking for: \${PKGS[*]}"
    ;;
  upgrade|full-upgrade|dist-upgrade)
    /usr/bin/apt-get -s upgrade "$@"
    ;;
  *)
    exec "$REAL_BIN" "$@"
    ;;
esac
`;

  writeExecutableScript(path.join(binDir, 'apt'), aptWrapper);
  writeExecutableScript(path.join(binDir, 'apt-get'), aptWrapper);

  const enterScriptPath = path.join(nsDir, 'enter.sh');
  writeExecutableScript(
    enterScriptPath,
    `#!/usr/bin/env bash
NS_DIR="${nsDir}"
mount --bind "$NS_DIR/lists" /var/lib/apt/lists 2>/dev/null || true
mount --bind "$NS_DIR/cache" /var/cache/apt 2>/dev/null || true
mount --bind "$NS_DIR/log" /var/log/apt 2>/dev/null || true
mount --bind "$NS_DIR/apt-conf" /etc/apt/apt.conf.d 2>/dev/null || true
exec /bin/bash -i
`,
  );

  const extraPath = [
    binDir,
    path.join(sysrootDir, 'usr', 'local', 'bin'),
    path.join(sysrootDir, 'usr', 'bin'),
    path.join(sysrootDir, 'usr', 'games'),
    path.join(sysrootDir, 'bin'),
    path.join(sysrootDir, 'usr', 'sbin'),
    path.join(sysrootDir, 'sbin'),
  ].join(':');

  const extraLdPath = [
    path.join(sysrootDir, 'usr', 'lib', 'x86_64-linux-gnu'),
    path.join(sysrootDir, 'usr', 'lib'),
    path.join(sysrootDir, 'lib', 'x86_64-linux-gnu'),
    path.join(sysrootDir, 'lib'),
  ].join(':');

  return { nsDir, enterScriptPath, extraPath, extraLdPath };
}

export interface LocalLinuxEnvSetup {
  homeDir: string;
  bashPath: string;
  useUserMountNs: boolean;
  enterScriptPath: string | null;
  extraPath: string;
  extraLdPath: string;
}

export async function ensureLocalLinuxEnvironment(): Promise<LocalLinuxEnvSetup> {
  const requiredDirs = ['/workspace', '/root', '/tmp', '/home', '/etc', '/usr', '/var', '/opt'];
  for (const dir of requiredDirs) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    } catch {
      // Read-only or already managed by OS
    }
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const homeDir = resolveWritableHomeDir();
  const bashPath = fs.existsSync('/bin/bash') ? '/bin/bash' : '/usr/bin/bash';

  let useUserMountNs = false;
  let enterScriptPath: string | null = null;
  let extraPath = '';
  let extraLdPath = '';

  if (uid !== 0) {
    useUserMountNs = await isUserMountNsAvailable();
    if (useUserMountNs) {
      const ns = prepareUserNamespaceRoot(uid);
      enterScriptPath = ns.enterScriptPath;
      extraPath = ns.extraPath;
      extraLdPath = ns.extraLdPath;
    } else if (!fs.existsSync('/usr/bin/sudo')) {
      const localBin = path.join(homeDir, '.local', 'bin');
      if (ensureWritableDir(localBin)) {
        ensureSudoWrapper(localBin);
        extraPath = localBin;
      }
    }
  } else if (!fs.existsSync('/usr/bin/sudo')) {
    const localBin = path.join(homeDir, '.local', 'bin');
    if (ensureWritableDir(localBin)) {
      ensureSudoWrapper(localBin);
      extraPath = localBin;
    }
  }

  const bashrcPath = path.join(homeDir, '.bashrc');
  const block = buildBashrcBlock(homeDir, extraPath, extraLdPath);
  try {
    const existing = fs.existsSync(bashrcPath) ? fs.readFileSync(bashrcPath, 'utf8') : '';
    const startIdx = existing.indexOf(WEBLINUX_BASHRC_BLOCK_START);
    const endMarker = '# <<< weblinux <<<';
    const endIdx = existing.indexOf(endMarker);
    if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
      const updated = `${existing.slice(0, startIdx)}${block}${existing.slice(endIdx + endMarker.length)}`;
      fs.writeFileSync(bashrcPath, updated, { mode: 0o644 });
    } else if (startIdx === -1) {
      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      fs.writeFileSync(bashrcPath, `${existing}${prefix}\n${block}\n`, { mode: 0o644 });
    }
  } catch {
    // Non-fatal if homeDir is read-only; PTY env still provides PS1
  }

  return {
    homeDir,
    bashPath,
    useUserMountNs,
    enterScriptPath,
    extraPath,
    extraLdPath,
  };
}

export function getSanitizedShellEnv(setup: LocalLinuxEnvSetup): Record<string, string> {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  let username = 'root';
  if (uid !== 0 && !setup.useUserMountNs) {
    try {
      username = os.userInfo().username || 'user';
    } catch {
      username = 'user';
    }
  }

  const basePath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  const env: Record<string, string> = {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    HOME: setup.homeDir,
    USER: username,
    LOGNAME: username,
    SHELL: setup.bashPath,
    PATH: setup.extraPath ? `${setup.extraPath}:${basePath}` : basePath,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    HISTFILE: path.join(setup.homeDir, '.bash_history'),
    HISTSIZE: '5000',
    HISTFILESIZE: '10000',
    DEBIAN_FRONTEND: 'noninteractive',
    PS1: '\\[\\e[1;32m\\]\\u@weblinux\\[\\e[0m\\]:\\[\\e[1;34m\\]\\w\\[\\e[0m\\]\\$ ',
  };

  if (setup.extraLdPath) {
    env.LD_LIBRARY_PATH = setup.extraLdPath;
  }

  return env;
}

export async function ensureDockerContainer(rawSessionId: string): Promise<string> {
  const sessionId = sanitizeSessionId(rawSessionId);
  const docker = getDockerClient();
  const containerName = `weblinux-ct-${sessionId}`;
  const workspaceVol = `weblinux-ws-${sessionId}`;
  const rootVol = `weblinux-home-${sessionId}`;

  // Ensure image exists locally; fall back to ubuntu:24.04 if custom image is not built
  let targetImage = config.dockerImage;
  try {
    await docker.getImage(targetImage).inspect();
  } catch {
    if (targetImage !== 'ubuntu:24.04') {
      try {
        await docker.getImage('ubuntu:24.04').inspect();
        targetImage = 'ubuntu:24.04';
      } catch {
        throw new Error(
          `Docker image "${config.dockerImage}" not found. Build it with "docker build -t ${config.dockerImage} -f docker/Dockerfile ."`,
        );
      }
    } else {
      throw new Error(`Docker image "${targetImage}" not found locally.`);
    }
  }

  try {
    const existing = docker.getContainer(containerName);
    const info = await existing.inspect();
    if (!info.State.Running) {
      await existing.start();
    }
    return containerName;
  } catch {
    // Container does not exist yet; create persistent volumes and container
  }

  for (const volName of [workspaceVol, rootVol]) {
    try {
      await docker.getVolume(volName).inspect();
    } catch {
      await docker.createVolume({
        Name: volName,
        Labels: { 'weblinux.session': sessionId },
      });
    }
  }

  const container = await docker.createContainer({
    name: containerName,
    Image: targetImage,
    Hostname: 'weblinux',
    Tty: true,
    OpenStdin: true,
    WorkingDir: '/root',
    Env: [
      'TERM=xterm-256color',
      'COLORTERM=truecolor',
      'LANG=C.UTF-8',
      'HOME=/root',
      'USER=root',
    ],
    Cmd: ['/bin/sleep', 'infinity'],
    Labels: {
      'weblinux.managed': 'true',
      'weblinux.session': sessionId,
    },
    HostConfig: {
      Memory: config.containerMemoryBytes,
      MemorySwap: config.containerMemoryBytes,
      NanoCpus: config.containerNanoCpus,
      PidsLimit: config.containerPidsLimit,
      Privileged: false,
      CapDrop: ['ALL'],
      CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID', 'NET_RAW', 'SYS_CHROOT'],
      SecurityOpt: ['no-new-privileges:true'],
      Binds: [`${workspaceVol}:/workspace`, `${rootVol}:/root`],
      RestartPolicy: { Name: 'unless-stopped' },
    },
  });

  await container.start();
  return containerName;
}

export async function stopAndRemoveSessionContainer(rawSessionId: string): Promise<void> {
  if (!(await isDockerEngineAvailable())) return;
  const sessionId = sanitizeSessionId(rawSessionId);
  const docker = getDockerClient();
  const containerName = `weblinux-ct-${sessionId}`;
  try {
    const container = docker.getContainer(containerName);
    const info = await container.inspect();
    if (info.State.Running) {
      await container.stop({ t: 2 });
    }
    await container.remove({ force: true });
  } catch {
    // Container already removed or never existed
  }
}

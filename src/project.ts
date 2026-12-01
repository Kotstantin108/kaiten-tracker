/**
 * Скрипт владельца: подключение проекта к kaiten — где проект сейчас и что
 * дальше, первый `kaiten.json`, ещё один репозиторий кода. Порядок шагов и
 * тексты — `project-plan.ts`; схема целиком — `docs/new-project.md`.
 *
 * Не команда `kaiten`: проект подключает владелец, а не агент проекта.
 *
 *   pnpm run project --tasks <папка> [--code <папка>]…
 *       Только чтение: шаги подключения по порядку и следующий — с командой.
 *       --code — репозиторий кода для проверки (.kaiten, скилл, блок правил).
 *
 *   pnpm run project --init <папка> --key <ключ> --title "<Название>" --repo <имя[:Подпись]>… [--apply]
 *       Первый kaiten.json и проверка формата задач (CI) в рабочей копии
 *       репозитория задач. Где в Kaiten вести задачи, скрипт спрашивает:
 *       --space "<пространство>" — существующее или новое (его заведёт setup),
 *       [--folder "<папка>"] [--board "<доска>"] [--lane <репозиторий>=<дорожка>]…
 *       В терминале — вопросом со списком пространств аккаунта; без терминала
 *       (агент) — отказом с тем же списком: спросить владельца и повторить с
 *       флагом. Ещё: --team "<команда>"…, --person <ключ>=<почта git>…,
 *       --tasks-url <адрес>, --hosting github|gitlab (свой сервер).
 *
 *   pnpm run project --tasks <папка> --add-repo <имя[:Подпись]> (--lane "<дорожка>" | --no-lane) [--apply]
 *       Ещё один репозиторий кода в kaiten.json. Дорожку доски скрипт
 *       спрашивает так же: вопросом или отказом со списком дорожек.
 *
 * БЕЗ `--apply` файлы не пишутся. В Kaiten скрипт не пишет никогда — только
 * читает пространства и дорожки для вопроса; структуру заводит `setup`.
 *
 * Вход в Kaiten (нужен только для списков): KAITEN_DOMAIN/KAITEN_TOKEN
 * (`.env`), иначе `kaiten` в `kaiten.settings.json`.
 *
 * Коды выхода: 0 — ок; 1 — есть несделанные шаги; 2 — отказ: чего-то не
 * хватает в вызове.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { loadTasksRepoConfig, TASKS_REPO_CONFIG, TasksRepoConfigSchema } from './config.js';
import { HOSTINGS, hostingOf, parseRepoAddress, unknownHost, type Hosting } from './core/hosting.js';
import { rulesState, SKILL_PATH, skillState } from './core/repo-connect.js';
import { buildIndex } from './core/tasks-index.js';
import { endWith } from './exit.js';
import { SETTINGS_PATH } from './kaiten-cli.js';
import { KaitenClient } from './kaiten-client.js';
import { loadSettings, readProjectFile } from './kaiten-context.js';
import {
  formatSteps,
  initConfig,
  parsePairFlag,
  parseRepoFlag,
  projectSteps,
  resolveSpace,
  spaceChoices,
  spacePath,
  withRepo,
  type CodeRepoFacts,
  type ProjectFacts,
  type RepoSpec,
  type SpaceChoice,
} from './project-plan.js';
import { gitText } from './task-store.js';
import { readTasksTree } from './tasks-files.js';

/** Отказ: в вызове чего-то не хватает. Сообщение — что передать. */
class Refusal extends Error {}

const TOOL = fileURLToPath(new URL('..', import.meta.url));
const TOOL_SKILL = join(TOOL, 'skills', 'kaiten', 'SKILL.md');
const LINT_TEMPLATES: Record<Hosting, string> = { github: '.github/workflows/tasks-lint.yml', gitlab: '.gitlab-ci.yml' };
const DEFAULT_BOARD = 'Задачи';
const DEFAULT_TEAM = 'Разработка';

const interactive = (): boolean => process.stdin.isTTY === true && process.stdout.isTTY === true;

function folderArg(value: string | undefined, flag: string): string {
  if (!value) throw new Refusal(`Укажите ${flag} <рабочая копия репозитория задач>`);
  const dir = resolve(process.env.INIT_CWD ?? process.cwd(), value);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Refusal(`Нет папки ${dir}: ${flag} — рабочая копия репозитория задач (git clone или новая папка с git init)`);
  return dir;
}

function gitOrNull(dir: string, args: string[]): string | null {
  try {
    return gitText(dir, args);
  } catch {
    return null;
  }
}

function readOrNull(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

/** Клиент Kaiten для списков; `null` — входа нет, и это не ошибка: имена можно назвать флагами. */
function kaitenOrNull(): KaitenClient | null {
  let settings;
  try {
    settings = loadSettings(SETTINGS_PATH);
  } catch {
    settings = undefined;
  }
  const domain = process.env.KAITEN_DOMAIN ?? settings?.kaiten?.domain;
  const token = process.env.KAITEN_TOKEN ?? settings?.kaiten?.token;
  return domain && token ? new KaitenClient({ domain, token, minIntervalMs: 150, maxRetries: 1 }) : null;
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** Ответ на вопрос со списком: номер строки — вариант из списка, иначе — сам текст. */
function pick<T>(answer: string, options: readonly T[]): T | string {
  return /^\d+$/.test(answer) && Number(answer) >= 1 && Number(answer) <= options.length ? options[Number(answer) - 1] : answer;
}

const NO_LOGIN = 'нет входа в Kaiten — KAITEN_DOMAIN и KAITEN_TOKEN в .env или kaiten в настройках';

// ── где проект сейчас ────────────────────────────────────────────────────

function codeFacts(dir: string): CodeRepoFacts {
  const toolSkill = readFileSync(TOOL_SKILL, 'utf8');
  // Только свой `.kaiten`: файл выше по дереву — чужого репозитория.
  const projectFile = existsSync(join(dir, '.kaiten')) ? readProjectFile(dir) : { missing: true as const };
  const rules = ['CLAUDE.md', 'AGENTS.md'].map((name) => rulesState(readOrNull(join(dir, name))));
  return {
    dir,
    projectFile,
    skill: skillState(toolSkill, readOrNull(join(dir, SKILL_PATH))),
    rules: rules.includes('fresh') ? 'fresh' : rules.includes('stale') ? 'stale' : 'missing',
  };
}

function collectFacts(tasksDir: string, codeDirs: readonly string[]): ProjectFacts {
  const configPath = join(tasksDir, TASKS_REPO_CONFIG);
  let config: ProjectFacts['config'];
  if (!existsSync(configPath)) config = { state: 'missing' };
  else {
    try {
      config = { state: 'ok', loaded: loadTasksRepoConfig(configPath) };
    } catch (error) {
      config = { state: 'invalid', error: (error as Error).message };
    }
  }
  const repo = existsSync(join(tasksDir, '.git'));
  const unpushed = repo ? gitOrNull(tasksDir, ['rev-list', '--count', '@{u}..HEAD', '--', TASKS_REPO_CONFIG]) : null;
  let tasks: ProjectFacts['tasks'] = null;
  if (config.state === 'ok') {
    const tree = readTasksTree(tasksDir);
    const index = buildIndex(tree.files, tree.logs);
    tasks = { total: index.tasks.length, openWithoutCard: index.tasks.filter((t) => !t.closed && t.fm.tracker === undefined).length };
  }
  return {
    tasksDir,
    config,
    git: {
      repo,
      origin: (repo ? gitOrNull(tasksDir, ['remote', 'get-url', 'origin']) : null) || undefined,
      configDirty: repo && (gitOrNull(tasksDir, ['status', '--porcelain', '--', TASKS_REPO_CONFIG]) ?? '') !== '',
      unpushed: unpushed === null || !/^\d+$/.test(unpushed) ? null : Number(unpushed),
    },
    lint: Object.values(LINT_TEMPLATES).some((path) => existsSync(join(tasksDir, path))),
    code: codeDirs.map(codeFacts),
    tasks,
  };
}

function status(tasksDir: string, codeDirs: readonly string[]): void {
  const steps = projectSteps(collectFacts(tasksDir, codeDirs));
  console.log(formatSteps(steps).join('\n'));
  if (steps.some((s) => s.level === 'fail')) endWith(1);
}

// ── пространство и дорожка: спросить ─────────────────────────────────────

interface Where {
  space: string;
  folder?: string;
  /** Что это значит в аккаунте — строкой для плана. */
  note: string;
  /** id существующего пространства — чтобы показать его доски и дорожки. */
  spaceId?: number;
}

function describeSpace(choices: readonly SpaceChoice[] | null, space: string, folder: string | undefined): Where {
  if (!choices) return { space, folder, note: 'с аккаунтом не сверено — нет входа в Kaiten' };
  const answer = resolveSpace(choices, space, folder);
  if ('error' in answer) throw new Refusal(answer.error);
  if (answer.kind === 'new') return { space, folder, note: 'такого в аккаунте нет — его заведёт setup' };
  if (answer.kind === 'move') return { space: answer.title, folder: answer.folder, spaceId: answer.id, note: `уже есть на верхнем уровне — setup перенесёт его в папку «${answer.folder}»` };
  return { space: answer.title, folder: answer.folder, spaceId: answer.id, note: 'уже есть в аккаунте' };
}

/** Где в Kaiten вести задачи нового проекта: флаг, вопрос в терминале или отказ со списком. */
async function whereToKeep(client: KaitenClient | null, flags: { space?: string; folder?: string }): Promise<Where> {
  const choices = client ? spaceChoices(await client.listSpaces()) : null;
  if (flags.space) return describeSpace(choices, flags.space, flags.folder);

  const list = choices ? choices.map((c, i) => `  ${i + 1}. ${spacePath(c)}`) : [];
  const head = 'Где в Kaiten вести задачи проекта? Пространства аккаунта:';
  if (!interactive()) {
    throw new Refusal(
      [
        'Не сказано, где в Kaiten вести задачи проекта, — это решает владелец проекта.',
        ...(choices ? [head, ...list] : [`Пространства аккаунта не показать: ${NO_LOGIN}.`]),
        'Спросите владельца и повторите с --space "<пространство>": существующее из списка или новое имя — его заведёт setup.',
        'Пространство внутри папки — ещё и --folder "<папка>".',
      ].join('\n'),
    );
  }
  console.log(choices ? [head, ...list].join('\n') : `Пространства аккаунта не показать: ${NO_LOGIN}.`);
  const answer = await ask('Номер из списка или имя нового пространства: ');
  if (!answer) throw new Refusal('Пространство не названо.');
  const picked = pick(answer, choices ?? []);
  if (typeof picked !== 'string') return { space: picked.title, folder: picked.folder, spaceId: picked.id, note: 'уже есть в аккаунте' };
  const folder = flags.folder ?? ((await ask('Папка для нового пространства (пусто — верхний уровень): ')) || undefined);
  return describeSpace(choices, picked, folder);
}

/** Дорожки доски по именам; пусто — доски нет, дорожек нет или не прочитать. */
async function laneTitles(client: KaitenClient | null, spaceId: number | undefined, board: { title?: string; id?: number }): Promise<string[]> {
  if (!client || spaceId === undefined) return [];
  const boards = await client.listBoards(spaceId);
  const found = boards.find((b) => (board.id !== undefined ? b.id === board.id : b.title.trim().toLowerCase() === (board.title ?? '').trim().toLowerCase()));
  return (found?.lanes ?? []).flatMap((l) => (l.title ? [l.title] : []));
}

// ── новый проект ─────────────────────────────────────────────────────────

interface InitFlags {
  key?: string;
  title?: string;
  repo?: string[];
  space?: string;
  folder?: string;
  board?: string;
  lane?: string[];
  team?: string[];
  person?: string[];
  'tasks-url'?: string;
  hosting?: string;
  apply?: boolean;
}

function parsed<T extends object>(result: T | { error: string }): T {
  if ('error' in result) throw new Refusal(result.error);
  return result;
}

async function init(dir: string, flags: InitFlags): Promise<void> {
  const configPath = join(dir, TASKS_REPO_CONFIG);
  if (existsSync(configPath)) throw new Refusal(`В ${dir} уже есть ${TASKS_REPO_CONFIG}. Что сделано и что дальше: pnpm run project --tasks "${dir}"`);
  const missing = [!flags.key ? '--key <ключ проекта: латиница, цифры, дефис>' : '', !flags.title ? '--title "<Название проекта>"' : '', !flags.repo?.length ? '--repo <репозиторий кода[:Подпись в Kaiten]> (можно несколько)' : ''].filter(Boolean);
  if (missing.length > 0) throw new Refusal(`Не хватает:\n${missing.map((m) => `  ${m}`).join('\n')}`);
  const title = flags.title ?? '';
  const repos: RepoSpec[] = (flags.repo ?? []).map((value) => parsed(parseRepoFlag(value)));
  const names = repos.map((r) => r.name);
  for (const value of flags.lane ?? []) {
    const lane = parsed(parsePairFlag('--lane', value));
    const repo = repos.find((r) => r.name === lane.key);
    if (!repo) throw new Refusal(`--lane ${value}: репозитория «${lane.key}» среди --repo нет (есть: ${names.join(', ')})`);
    repo.lane = lane.value;
  }
  const people = (flags.person ?? []).map((value) => {
    const pair = parsed(parsePairFlag('--person', value));
    return { key: pair.key, email: pair.value };
  });
  const hosting = flags.hosting === undefined ? undefined : (HOSTINGS.find((h) => h === flags.hosting) ?? null);
  if (hosting === null) throw new Refusal(`--hosting: ${HOSTINGS.join(', ')}`);
  const tasksUrl = flags['tasks-url'] ?? (gitOrNull(dir, ['remote', 'get-url', 'origin']) || undefined);
  const host = unknownHost(tasksUrl, hosting);
  if (host) throw new Refusal(`Репозиторий задач лежит на ${host} — по адресу не понять, GitHub это или GitLab. Укажите --hosting ${HOSTINGS.join('|')}`);

  const client = kaitenOrNull();
  const where = await whereToKeep(client, flags);
  const board = flags.board ?? DEFAULT_BOARD;
  const lanes = await laneTitles(client, where.spaceId, { title: board });
  const boardTaken = where.spaceId !== undefined && client !== null && (await client.listBoards(where.spaceId)).some((b) => b.title.trim().toLowerCase() === board.trim().toLowerCase());
  if (interactive() && !flags.lane?.length) {
    if (lanes.length > 0) console.log(`Дорожки доски «${board}»:\n${lanes.map((l, i) => `  ${i + 1}. ${l}`).join('\n')}`);
    for (const repo of repos) {
      const answer = pick(await ask(`Дорожка для репозитория ${repo.name} — номер, имя новой или пусто (без дорожки): `), lanes);
      if (answer) repo.lane = answer;
    }
  }

  const config = initConfig({ key: flags.key ?? '', title, space: where.space, board, folder: where.folder, repos, teams: flags.team?.length ? flags.team : [DEFAULT_TEAM], people, tasksUrl, hosting: hosting ?? undefined });
  const check = TasksRepoConfigSchema.safeParse(config);
  if (!check.success) throw new Refusal(`Описание проекта не складывается: ${check.error.issues.map((i) => `${i.path.join('.') || '(корень)'}: ${i.message}`).join('; ')}`);

  const address = parseRepoAddress(tasksUrl);
  const lintPath = LINT_TEMPLATES[(address ? hostingOf(address, hosting ?? undefined) : null) ?? 'github'];
  const writeLint = !Object.values(LINT_TEMPLATES).some((path) => existsSync(join(dir, path)));
  const text = `${JSON.stringify(config, null, 2)}\n`;

  console.log(`Проект ${title} (${flags.key ?? ''}) → ${dir}`);
  console.log(`Задачи в Kaiten: пространство «${spacePath({ title: where.space, folder: where.folder })}» (${where.note}), доска «${board}».`);
  if (boardTaken) console.log(`Доска «${board}» в этом пространстве уже есть: проект будет вести её. Одну доску ведёт один репозиторий задач — если её ведёт другой проект, назовите другую: --board "<доска>".`);
  for (const repo of repos) console.log(`  репозиторий кода ${repo.name} (в Kaiten — «${repo.label}»): ${repo.lane ? `дорожка «${repo.lane}»${!client || lanes.some((l) => l.trim().toLowerCase() === (repo.lane ?? '').trim().toLowerCase()) ? '' : ' — новая, её заведёт setup'}` : 'без своей дорожки'}`);
  if (!tasksUrl) console.log('Адрес репозитория задач неизвестен (у папки нет origin): добавьте origin или --tasks-url <адрес>.');
  if (people.length === 0) console.log('Реестр людей пуст: --person <ключ>=<почта git> (можно несколько) или впишите позже в kaiten.json.');
  console.log(flags.apply ? 'APPLY — записываю' : 'DRY-RUN — ничего не записано, только план');
  console.log(`  ${TASKS_REPO_CONFIG}:\n${text.trimEnd().split('\n').map((l) => `    ${l}`).join('\n')}`);
  if (writeLint) console.log(`  ${lintPath}: проверка формата задач (CI) — из шаблона; задайте в репозитории переменную KAITEN_TRACKER_REPO`);
  if (!flags.apply) {
    console.log('Записать: тот же вызов с --apply (и с теми же ответами флагами: --space, --lane).');
    return;
  }
  writeFileSync(configPath, text, 'utf8');
  if (writeLint) {
    mkdirSync(dirname(join(dir, lintPath)), { recursive: true });
    copyFileSync(join(TOOL, 'templates', 'tasks-repo', lintPath), join(dir, lintPath));
  }
  console.log(`Записано. Дальше: pnpm run project --tasks "${dir}"`);
}

// ── ещё один репозиторий кода ────────────────────────────────────────────

async function addRepo(dir: string, flags: { 'add-repo'?: string; lane?: string[]; 'no-lane'?: boolean; apply?: boolean }): Promise<void> {
  const configPath = join(dir, TASKS_REPO_CONFIG);
  if (!existsSync(configPath)) throw new Refusal(`В ${dir} нет ${TASKS_REPO_CONFIG}: проект ещё не описан — pnpm run project --init`);
  const loaded = loadTasksRepoConfig(configPath);
  const repo = parsed(parseRepoFlag(flags['add-repo'] ?? ''));
  if ((flags.lane?.length ?? 0) > 1) throw new Refusal('--lane — одна дорожка: имя без «репозиторий=».');
  if (flags.lane?.length && flags['no-lane']) throw new Refusal('Либо --lane "<дорожка>", либо --no-lane.');

  const boardId = loaded.project.mapping?.boardId;
  if (flags.lane?.length) repo.lane = flags.lane[0];
  else if (!flags['no-lane']) {
    // Дорожки — с доски проекта: пространство находится по её id из прошлого setup.
    const client = boardId === undefined ? null : kaitenOrNull();
    const space = client ? (await client.listSpaces()).find((s) => (s.boards ?? []).some((b) => b.id === boardId)) : undefined;
    const lanes = await laneTitles(client, space?.id, { id: boardId });
    const list = lanes.length > 0 ? [`Дорожки доски «${loaded.project.kaiten.board}»:`, ...lanes.map((l, i) => `  ${i + 1}. ${l}`)] : [`Дорожек доски не показать${client ? '' : boardId === undefined ? ': доска ещё не заведена (pnpm run setup)' : `: ${NO_LOGIN}`}.`];
    if (!interactive()) {
      throw new Refusal(
        [`Не сказано, на какой дорожке доски вести задачи репозитория ${repo.name}, — это решает владелец проекта.`, ...list, 'Спросите владельца и повторите с --lane "<дорожка>" (существующая или новая — её заведёт setup) или с --no-lane: карточки — на дорожке по умолчанию.'].join('\n'),
      );
    }
    console.log(list.join('\n'));
    const answer = pick(await ask(`Дорожка для репозитория ${repo.name} — номер, имя новой или пусто (без дорожки): `), lanes);
    if (answer) repo.lane = answer;
  }

  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  const next = parsed(withRepo(raw, repo));
  const check = TasksRepoConfigSchema.safeParse(next);
  if (!check.success) throw new Refusal(`Описание проекта не складывается: ${check.error.issues.map((i) => `${i.path.join('.') || '(корень)'}: ${i.message}`).join('; ')}`);

  console.log(`Проект ${loaded.project.title}: репозиторий кода ${repo.name} (в Kaiten — «${repo.label}»), ${repo.lane ? `дорожка «${repo.lane}»` : 'без своей дорожки'}`);
  console.log(flags.apply ? 'APPLY — записываю' : 'DRY-RUN — ничего не записано, только план');
  if (!flags.apply) {
    console.log(`Записать: тот же вызов с --apply${repo.lane ? ` --lane "${repo.lane}"` : ' --no-lane'}.`);
    return;
  }
  writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  console.log(`Записано в ${TASKS_REPO_CONFIG}. Дальше: pnpm run project --tasks "${dir}"`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      tasks: { type: 'string' },
      code: { type: 'string', multiple: true },
      init: { type: 'string' },
      'add-repo': { type: 'string' },
      key: { type: 'string' },
      title: { type: 'string' },
      repo: { type: 'string', multiple: true },
      space: { type: 'string' },
      folder: { type: 'string' },
      board: { type: 'string' },
      lane: { type: 'string', multiple: true },
      'no-lane': { type: 'boolean' },
      team: { type: 'string', multiple: true },
      person: { type: 'string', multiple: true },
      'tasks-url': { type: 'string' },
      hosting: { type: 'string' },
      apply: { type: 'boolean' },
    },
  });
  if (values.init !== undefined) return init(folderArg(values.init, '--init'), values);
  const dir = folderArg(values.tasks, '--tasks');
  if (values['add-repo'] !== undefined) return addRepo(dir, values);
  const cwd = process.env.INIT_CWD ?? process.cwd();
  status(dir, (values.code ?? []).map((code) => resolve(cwd, code)));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  endWith(2);
});

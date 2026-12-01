/**
 * Подключение проекта к kaiten — чистая часть скрипта владельца
 * `pnpm run project` (`project.ts`).
 *
 * ЗАЧЕМ. Проект подключают редко, а шагов пять, и у каждого свой скрипт.
 * Порядок держит не документ, а этот модуль: по фактам (что лежит в
 * репозитории задач, что записано в `kaiten.json`, что в репозиториях кода)
 * он говорит, какие шаги сделаны и какой следующий, — вместе с командой.
 *
 * ТРИ ДЕЛА
 *   · `projectSteps` — где проект сейчас и что дальше (только чтение);
 *   · `initConfig` — первый `kaiten.json` нового проекта;
 *   · `withRepo` — ещё один репозиторий кода в проекте.
 *
 * ГДЕ В KAITEN ВЕСТИ ЗАДАЧИ — решает владелец, и скрипт это спрашивает:
 * пространство у нового проекта (`resolveSpace`), дорожку доски у нового
 * репозитория кода. Варианты берутся из аккаунта на лету. Имена живого
 * аккаунта в этот репозиторий не попадают: ответ уходит в `kaiten.json`
 * репозитория задач.
 */

import { domainField, foundSetting, juniorSetting, storeNameOf, visualSetting, type LoadedProject, type People } from './config.js';
import { hostingProblem, type Hosting } from './core/hosting.js';
import type { RulesState, SkillState } from './core/repo-connect.js';
import type { Space } from './kaiten-client.js';
import type { ProjectFileResult } from './kaiten-context.js';

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

// ── флаги ────────────────────────────────────────────────────────────────

export interface RepoSpec {
  /** Имя репозитория кода — оно же поле `repo` задачи. */
  name: string;
  /** Подпись варианта в поле «Репозиторий» карточки. */
  label: string;
  /** Дорожка продукта на доске. */
  lane?: string;
}

/** `acme-app` или `acme-app:Acme-app` (имя и подпись в Kaiten). */
export function parseRepoFlag(value: string): RepoSpec | { error: string } {
  const [name, ...rest] = value.split(':');
  const label = rest.join(':').trim();
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return { error: `репозиторий «${value}»: имя — латиница, цифры, точка, дефис, подчёркивание; подпись — после двоеточия (acme-app:Acme-app)` };
  return { name, label: label || name };
}

/** `ключ=значение` — для `--lane acme-app=Приложение` и `--person alice=alice@example.com`. */
export function parsePairFlag(flag: string, value: string): { key: string; value: string } | { error: string } {
  const at = value.indexOf('=');
  const key = at === -1 ? '' : value.slice(0, at).trim();
  const rest = at === -1 ? '' : value.slice(at + 1).trim();
  if (!key || !rest) return { error: `${flag} ${value}: нужно <ключ>=<значение>` };
  return { key, value: rest };
}

// ── пространство ─────────────────────────────────────────────────────────

/** Пространство аккаунта как вариант ответа на «где вести задачи». */
export interface SpaceChoice {
  id: number;
  title: string;
  /** Папка (пространство верхнего уровня), если она видна токену. */
  folder?: string;
}

/** Живые пространства аккаунта, папки — рядом со своим содержимым. */
export function spaceChoices(spaces: readonly Space[]): SpaceChoice[] {
  const alive = spaces.filter((s) => s.archived !== true);
  const byUid = new Map(alive.flatMap((s) => (s.uid ? [[s.uid, s] as const] : [])));
  return alive
    .map((s) => {
      const parent = s.parent_entity_uid ? byUid.get(s.parent_entity_uid) : undefined;
      // Папкой схема называет только верхний уровень (`findFolder`): глубже — без папки.
      return { id: s.id, title: s.title, ...(parent && !parent.parent_entity_uid ? { folder: parent.title } : {}) };
    })
    .sort((a, b) => spacePath(a).localeCompare(spacePath(b), 'ru'));
}

export const spacePath = (choice: Pick<SpaceChoice, 'title' | 'folder'>): string => (choice.folder ? `${choice.folder} / ${choice.title}` : choice.title);

export type SpaceAnswer =
  | { kind: 'existing'; id: number; title: string; folder?: string }
  /** Пространство есть на верхнем уровне, а назвали папку: `setup` перенесёт его в неё. */
  | { kind: 'move'; id: number; title: string; folder: string }
  | { kind: 'new'; title: string; folder?: string }
  | { error: string };

/**
 * Названное пространство против аккаунта — теми же правилами, какими его
 * потом найдёт `setup` (`findSpace`): в названной папке, иначе на верхнем
 * уровне, иначе единственное с таким именем.
 */
export function resolveSpace(choices: readonly SpaceChoice[], title: string, folder?: string): SpaceAnswer {
  const named = choices.filter((c) => same(c.title, title));
  if (folder) {
    const inFolder = named.find((c) => c.folder !== undefined && same(c.folder, folder));
    if (inFolder) return { kind: 'existing', id: inFolder.id, title: inFolder.title, folder: inFolder.folder };
    const top = named.find((c) => c.folder === undefined);
    if (top) return { kind: 'move', id: top.id, title: top.title, folder };
    return { kind: 'new', title, folder };
  }
  if (named.length === 0) return { kind: 'new', title };
  const top = named.find((c) => c.folder === undefined);
  if (top) return { kind: 'existing', id: top.id, title: top.title };
  if (named.length === 1) return { kind: 'existing', id: named[0].id, title: named[0].title, folder: named[0].folder };
  return { error: `Пространств «${title}» в аккаунте несколько (${named.map(spacePath).join('; ')}) — назовите папку: --folder "<папка>"` };
}

// ── первый kaiten.json ───────────────────────────────────────────────────

export interface InitInput {
  key: string;
  title: string;
  space: string;
  board: string;
  folder?: string;
  repos: readonly RepoSpec[];
  teams: readonly string[];
  people: ReadonlyArray<{ key: string; email: string }>;
  tasksUrl?: string;
  hosting?: Hosting;
}

/** Содержимое `kaiten.json` нового проекта — только обязательное; остальное владелец включает позже (`docs/kaiten-json.md`). */
export function initConfig(input: InitInput): Record<string, unknown> {
  return {
    project: input.key,
    title: input.title,
    kaiten: { space: input.space, board: input.board, repoField: `Репозиторий ${input.title}`, ...(input.folder ? { folder: input.folder } : {}) },
    ...(input.tasksUrl ? { tasksRepo: { name: storeNameOf(input.tasksUrl), url: input.tasksUrl, ...(input.hosting ? { hosting: input.hosting } : {}) } } : {}),
    repos: input.repos.map((r) => ({ name: r.name, label: r.label, ...(r.lane ? { lane: r.lane } : {}) })),
    teams: [...input.teams],
    defaultTeam: input.teams[0],
    people: {
      people: Object.fromEntries(input.people.map((p) => [p.key, {}])),
      emails: Object.fromEntries(input.people.map((p) => [p.email.toLowerCase(), p.key])),
    },
  };
}

/** `kaiten.json` с ещё одним репозиторием кода; остальное в файле не трогается. */
export function withRepo(raw: Record<string, unknown>, repo: RepoSpec): Record<string, unknown> | { error: string } {
  const repos = Array.isArray(raw.repos) ? (raw.repos as Array<Record<string, unknown>>) : [];
  if (repos.some((r) => r.name === repo.name)) return { error: `Репозиторий «${repo.name}» в проекте уже есть` };
  if (repos.some((r) => typeof r.label === 'string' && same(r.label, repo.label))) return { error: `Подпись «${repo.label}» в проекте уже занята — задайте другую: --add-repo ${repo.name}:<подпись>` };
  return { ...raw, repos: [...repos, { name: repo.name, label: repo.label, ...(repo.lane ? { lane: repo.lane } : {}) }] };
}

// ── где проект сейчас ────────────────────────────────────────────────────

/** Репозиторий кода, который владелец назвал для проверки (`--code`). */
export interface CodeRepoFacts {
  dir: string;
  projectFile: ProjectFileResult;
  skill: SkillState;
  rules: RulesState;
}

export interface ProjectFacts {
  /** Рабочая копия репозитория задач — как её назвать в командах. */
  tasksDir: string;
  config: { state: 'missing' } | { state: 'invalid'; error: string } | { state: 'ok'; loaded: LoadedProject & { people: People } };
  git: {
    /** Папка — репозиторий git. */
    repo: boolean;
    origin?: string;
    /** `kaiten.json` изменён или не добавлен в git. */
    configDirty: boolean;
    /** Сколько коммитов с `kaiten.json` не отправлено; `null` — у ветки нет удалённой. */
    unpushed: number | null;
  };
  /** Проверка формата задач (CI) лежит в репозитории задач. */
  lint: boolean;
  code: readonly CodeRepoFacts[];
  /** Задачи в файлах; `null` — не читались (нет описания проекта). */
  tasks: { total: number; openWithoutCard: number } | null;
}

export interface Step {
  /** `todo` — сделать нужно, а проверить отсюда нельзя (репозиторий кода не назван). */
  level: 'ok' | 'warn' | 'fail' | 'todo';
  what: string;
  /** Что сделать: команды и пояснения, по строке. */
  fix?: string[];
}

/** План и применение — двумя вызовами; мутация живого аккаунта — после «да» владельца. */
const OWNER_YES = 'Покажите план владельцу проекта; после его «да» — тот же вызов с --apply.';

/** Чего из описания проекта ещё нет в Kaiten: `setup` не запускали или запускали до правки `kaiten.json`. */
export function structureGaps(loaded: LoadedProject): string[] {
  const { project, config } = loaded;
  const mapping = project.mapping;
  if (!mapping) return ['пространство, доска, типы карточек и поля'];
  const gaps: string[] = [];
  for (const repo of project.repos) {
    if (mapping.repoProperty?.values?.[repo.name] === undefined) gaps.push(`вариант «${repo.label}» поля «${project.kaiten.repoField}»`);
    if (repo.lane && mapping.repoLanes?.[repo.name] === undefined) gaps.push(`дорожка «${repo.lane}»`);
  }
  if (project.kaiten.archiveLane && mapping.archiveLaneId === undefined) gaps.push(`дорожка «${project.kaiten.archiveLane}»`);
  for (const team of config.teams) if (mapping.teamProperty?.values[team] === undefined) gaps.push(`вариант «${team}» поля «Команда»`);
  if (foundSetting(project).state === 'needs-setup') gaps.push('колонка «Находки»');
  if (juniorSetting(project).state === 'needs-setup') gaps.push('поля «Можно младшему»');
  if (visualSetting(project).state === 'needs-setup') gaps.push('поле «Было / Стало»');
  const domains = Object.keys(project.domains ?? {});
  const domain = domainField(project);
  if (domains.length > 0 && domains.some((name) => domain?.values[name] === undefined)) gaps.push('поле «Домен»');
  return gaps;
}

const quoted = (path: string): string => `"${path}"`;

function codeSteps(facts: ProjectFacts, loaded: LoadedProject): Step[] {
  const tasks = quoted(facts.tasksDir);
  const tasksUrl = loaded.project.tasksRepo?.url ?? facts.git.origin;
  const names = loaded.project.repos.map((r) => r.name);
  const connect = (dir: string, repo: string): string => `pnpm run connect-repo ${dir} --tasks ${tasks} --repo ${repo}`;
  const steps: Step[] = [];
  const seen = new Set<string>();

  for (const code of facts.code) {
    const dir = quoted(code.dir);
    if ('missing' in code.projectFile) {
      const free = names.filter((n) => !facts.code.some((c) => 'file' in c.projectFile && c.projectFile.file.repo === n));
      steps.push({ level: 'fail', what: `${code.dir}: репозиторий кода не подключён`, fix: [`${connect(dir, free.length === 1 ? free[0] : `<${names.join('|')}>`)}   # план; записать — с --apply, затем закоммитить в репозитории кода`] });
      // Свободный продукт один — папка его: второй строкой «не проверен» он не идёт.
      if (free.length === 1) seen.add(free[0]);
      continue;
    }
    if ('error' in code.projectFile) {
      steps.push({ level: 'fail', what: `${code.dir}: файл .kaiten не читается — ${code.projectFile.error}`, fix: [`${connect(dir, `<${names.join('|')}>`)} --apply`] });
      continue;
    }
    const { repo, tasks: address } = code.projectFile.file;
    if (!names.includes(repo)) {
      steps.push({ level: 'fail', what: `${code.dir}: в .kaiten продукт «${repo}», в проекте такого нет (есть: ${names.join(', ')})`, fix: [`${connect(dir, `<${names.join('|')}>`)} --apply`, `Новый репозиторий кода: pnpm run project --tasks ${tasks} --add-repo ${repo}`] });
      continue;
    }
    seen.add(repo);
    if (tasksUrl && address !== tasksUrl) {
      steps.push({ level: 'fail', what: `репозиторий кода ${repo}: .kaiten ведёт в другой репозиторий задач`, fix: [`${connect(dir, repo)} --apply`] });
      continue;
    }
    const stale = [code.skill !== 'fresh' ? (code.skill === 'missing' ? 'нет скилла' : 'скилл устарел') : '', code.rules !== 'fresh' ? (code.rules === 'missing' ? 'нет блока правил' : 'блок правил устарел') : ''].filter(Boolean);
    if (stale.length > 0) steps.push({ level: 'fail', what: `репозиторий кода ${repo}: ${stale.join(', ')}`, fix: [`${connect(dir, repo)}   # план; записать — с --apply, затем закоммитить в репозитории кода`] });
    else steps.push({ level: 'ok', what: `репозиторий кода ${repo}: подключён, скилл и правила свежие` });
  }

  for (const name of names.filter((n) => !seen.has(n))) {
    // Подключён ли репозиторий, видно только в его папке: без `--code` шаг остаётся открытым.
    steps.push({
      level: 'todo',
      what: `репозиторий кода ${name}: не проверен`,
      fix: [`${connect('<папка репозитория кода>', name)}   # план; записать — с --apply, затем закоммитить в репозитории кода`, `Уже подключён — проверить: pnpm run project --tasks ${tasks} --code <папка репозитория кода>`],
    });
  }
  return steps;
}

/** Шаги подключения проекта по порядку: что сделано и что сделать. */
export function projectSteps(facts: ProjectFacts): Step[] {
  const tasks = quoted(facts.tasksDir);
  if (facts.config.state === 'missing') {
    return [
      {
        level: 'fail',
        what: 'в репозитории задач нет kaiten.json — проект не описан',
        fix: [`pnpm run project --init ${tasks} --key <ключ> --title "<Название>" --repo <репозиторий кода>   # спросит, где в Kaiten вести задачи`],
      },
    ];
  }
  if (facts.config.state === 'invalid') return [{ level: 'fail', what: `kaiten.json не читается — ${facts.config.error}`, fix: ['Исправьте файл: поля описаны в docs/kaiten-json.md.'] }];

  const { loaded } = facts.config;
  const { project } = loaded;
  const steps: Step[] = [{ level: 'ok', what: `kaiten.json: проект ${project.title} (${loaded.key}), репозитории кода: ${project.repos.map((r) => r.name).join(', ')}` }];

  const address = project.tasksRepo?.url ?? facts.git.origin;
  const hosting = hostingProblem({ url: address, hosting: project.tasksRepo?.hosting });
  if (!address) steps.push({ level: 'fail', what: 'адрес репозитория задач неизвестен: репозиторий кода не подключить, ссылок из карточек не будет', fix: ['Заведите репозиторий на GitHub или GitLab, добавьте его как origin и запишите адрес в kaiten.json: "tasksRepo": { "url": "<адрес>" }'] });
  else if (hosting) steps.push({ level: 'fail', what: 'не понять, где лежит репозиторий задач', fix: [hosting] });
  else steps.push({ level: 'ok', what: 'адрес репозитория задач известен' });

  if (Object.keys(loaded.people.emails).length === 0) {
    steps.push({ level: 'warn', what: 'реестр людей пуст: по почте git не понять, кто ведёт задачу', fix: ['Добавьте в kaiten.json: "people": { "people": { "<ключ>": { "name": "<Имя>" } }, "emails": { "<почта git>": "<ключ>" } }'] });
  } else steps.push({ level: 'ok', what: `людей в реестре: ${Object.keys(loaded.people.people).length}` });

  const gaps = structureGaps(loaded);
  if (gaps.length > 0) {
    steps.push({ level: 'fail', what: `в Kaiten не заведено: ${gaps.join(', ')}`, fix: [`pnpm run setup --tasks ${tasks}   # план: что будет создано в Kaiten`, OWNER_YES] });
  } else steps.push({ level: 'ok', what: `структура в Kaiten заведена: пространство «${project.kaiten.space}», доска «${project.kaiten.board}»` });

  if (!facts.git.repo) steps.push({ level: 'fail', what: 'папка задач — не репозиторий git', fix: ['git init, добавить origin — адрес репозитория задач на GitHub или GitLab.'] });
  else if (facts.git.configDirty) steps.push({ level: 'fail', what: 'kaiten.json изменён и не закоммичен: на других машинах проект прежний', fix: ['В репозитории задач: git add kaiten.json && git commit && git push'] });
  else if (facts.git.unpushed === null) steps.push({ level: 'fail', what: 'ветка репозитория задач ни разу не отправлена', fix: ['В репозитории задач: git push -u origin <ветка>'] });
  else if (facts.git.unpushed > 0) steps.push({ level: 'fail', what: 'kaiten.json закоммичен, но не отправлен', fix: ['В репозитории задач: git push'] });
  else steps.push({ level: 'ok', what: 'kaiten.json закоммичен и отправлен' });

  if (facts.lint) steps.push({ level: 'ok', what: 'проверка формата задач (CI) в репозитории задач есть' });
  else steps.push({ level: 'warn', what: 'проверки формата задач (CI) в репозитории задач нет', fix: ['Скопируйте шаблон из templates/tasks-repo/ (GitHub — .github/workflows/tasks-lint.yml, GitLab — .gitlab-ci.yml) и задайте переменную KAITEN_TRACKER_REPO.'] });

  steps.push(...codeSteps(facts, loaded));

  if (facts.tasks && facts.tasks.total === 0) steps.push({ level: 'ok', what: 'задач в файлах пока нет: карточки появятся с первой kaiten new' });
  else if (facts.tasks && facts.tasks.openWithoutCard > 0) {
    steps.push({
      level: gaps.length > 0 ? 'todo' : 'fail',
      what: `открытых задач без карточки Kaiten: ${facts.tasks.openWithoutCard}`,
      fix: [`pnpm run kaiten-sync --tasks ${address ?? '<адрес репозитория задач>'} --first-load   # план; задачи на машину загружает kaiten pull из подключённого репозитория кода`, OWNER_YES],
    });
  } else if (facts.tasks) steps.push({ level: 'ok', what: `у открытых задач карточки есть (задач в файлах: ${facts.tasks.total})` });

  return steps;
}

const MARK: Record<Step['level'], string> = { ok: '✓', warn: '!', fail: '✗', todo: '?' };

/**
 * Отчёт: шаги по порядку и первый несделанный — отдельно, как «что дальше».
 * Команда — только у него: остальные несделанные шаги получат её, когда
 * подойдёт их очередь, иначе агент исполнит их не по порядку. Предупреждения
 * очереди не держат, поэтому их совет — сразу при них.
 */
export function formatSteps(steps: readonly Step[]): string[] {
  const lines = steps.flatMap((s) => [`${MARK[s.level]} ${s.what}`, ...(s.level === 'warn' ? (s.fix ?? []) : []).map((f) => `    → ${f}`)]);
  const next = steps.find((s) => s.level === 'fail') ?? steps.find((s) => s.level === 'todo');
  if (!next) return [...lines, '', 'Проект подключён. Проверка с машины разработчика — из репозитория кода: kaiten doctor'];
  return [...lines, '', `Дальше: ${next.what}`, ...(next.fix ?? []).map((f) => `  ${f}`), 'Потом — снова pnpm run project: он назовёт следующий шаг.'];
}

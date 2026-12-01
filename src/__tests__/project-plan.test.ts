/**
 * Подключение проекта: порядок шагов держит код, а не документ. Проверяем,
 * что следующий шаг называется верно на каждой стадии, что первый
 * `kaiten.json` проходит схему и что пространство находится теми же
 * правилами, что у `setup`.
 */
import { describe, expect, it } from 'vitest';

import { projectFromTasksRepo, TasksRepoConfigSchema } from '../config.js';
import { formatSteps, initConfig, parsePairFlag, parseRepoFlag, projectSteps, resolveSpace, spaceChoices, structureGaps, withRepo, type CodeRepoFacts, type ProjectFacts } from '../project-plan.js';

const TASKS_URL = 'https://github.com/acme-org/acme-tasks.git';

const RAW = initConfig({
  key: 'acme',
  title: 'Acme',
  space: 'Разработка',
  board: 'Задачи',
  folder: 'Acme',
  repos: [
    { name: 'acme-app', label: 'Acme-app', lane: 'Приложение' },
    { name: 'acme-site', label: 'Acme-site' },
  ],
  teams: ['Разработка'],
  people: [{ key: 'alice', email: 'Alice@example.com' }],
  tasksUrl: TASKS_URL,
});

const MAPPING = {
  boardId: 20,
  laneId: 30,
  repoLanes: { 'acme-app': 31 },
  columns: { inbox: 100 },
  types: { story: 200 },
  priorityProperty: { id: 300, values: { p1: 3001 } },
  repoProperty: { id: 301, values: { 'acme-app': 3011, 'acme-site': 3012 } },
  teamProperty: { id: 302, values: { Разработка: 3021 } },
};

const loaded = (raw: Record<string, unknown>) => projectFromTasksRepo(JSON.stringify(raw));

const connected = (repo: string): CodeRepoFacts => ({ dir: `/code/${repo}`, projectFile: { file: { tasks: TASKS_URL, repo } }, skill: 'fresh', rules: 'fresh' });

function facts(over: Partial<ProjectFacts> = {}): ProjectFacts {
  return {
    tasksDir: '/work/acme-tasks',
    config: { state: 'ok', loaded: loaded({ ...RAW, mapping: MAPPING }) },
    git: { repo: true, origin: TASKS_URL, configDirty: false, unpushed: 0 },
    lint: true,
    code: [connected('acme-app'), connected('acme-site')],
    tasks: { total: 0, openWithoutCard: 0 },
    ...over,
  };
}

const next = (f: ProjectFacts): string => formatSteps(projectSteps(f)).join('\n').split('\nДальше: ')[1] ?? '';

describe('initConfig', () => {
  it('первый kaiten.json проходит схему проекта', () => {
    const parsed = TasksRepoConfigSchema.safeParse(RAW);
    expect(parsed.success).toBe(true);
    expect(RAW).toMatchObject({
      kaiten: { space: 'Разработка', board: 'Задачи', repoField: 'Репозиторий Acme', folder: 'Acme' },
      tasksRepo: { name: 'acme-tasks', url: TASKS_URL },
      defaultTeam: 'Разработка',
      people: { people: { alice: {} }, emails: { 'alice@example.com': 'alice' } },
    });
  });

  it('без адреса и папки — без этих полей', () => {
    const raw = initConfig({ key: 'acme', title: 'Acme', space: 'Acme', board: 'Задачи', repos: [{ name: 'acme-app', label: 'acme-app' }], teams: ['Разработка'], people: [] });
    expect(raw).not.toHaveProperty('tasksRepo');
    expect(raw.kaiten).not.toHaveProperty('folder');
    expect(TasksRepoConfigSchema.safeParse(raw).success).toBe(true);
  });
});

describe('флаги', () => {
  it('репозиторий: имя и подпись', () => {
    expect(parseRepoFlag('acme-app')).toEqual({ name: 'acme-app', label: 'acme-app' });
    expect(parseRepoFlag('acme-app:Acme-app')).toEqual({ name: 'acme-app', label: 'Acme-app' });
    expect(parseRepoFlag('акме')).toHaveProperty('error');
  });

  it('пара ключ=значение', () => {
    expect(parsePairFlag('--lane', 'acme-app=Приложение')).toEqual({ key: 'acme-app', value: 'Приложение' });
    expect(parsePairFlag('--lane', 'Приложение')).toHaveProperty('error');
  });
});

describe('пространство', () => {
  const choices = spaceChoices([
    { id: 1, uid: 'f1', title: 'Acme', parent_entity_uid: null, departments: [] },
    { id: 2, uid: 's2', title: 'Разработка', parent_entity_uid: 'f1' },
    { id: 3, uid: 'f3', title: 'Globex', parent_entity_uid: null },
    { id: 4, uid: 's4', title: 'Разработка', parent_entity_uid: 'f3' },
    { id: 5, uid: 's5', title: 'Общее' },
    { id: 6, uid: 's6', title: 'Старое', archived: true },
  ]);

  it('в списке — живые, вложенные — с папкой', () => {
    // Порядок — по алфавиту локали: кириллица и латиница встают по-разному, сверяем состав.
    expect(choices.map((c) => (c.folder ? `${c.folder} / ${c.title}` : c.title)).sort()).toEqual(['Acme', 'Acme / Разработка', 'Globex', 'Globex / Разработка', 'Общее']);
    expect(choices.findIndex((c) => c.title === 'Разработка' && c.folder === 'Acme') - choices.findIndex((c) => c.title === 'Acme')).toBe(1);
  });

  it('имя одно на разные папки — без папки отказ, с папкой — своё', () => {
    expect(resolveSpace(choices, 'Разработка')).toHaveProperty('error');
    expect(resolveSpace(choices, 'разработка', 'Globex')).toEqual({ kind: 'existing', id: 4, title: 'Разработка', folder: 'Globex' });
  });

  it('новое имя — новое пространство; верхнее с папкой — перенос', () => {
    expect(resolveSpace(choices, 'Initech')).toEqual({ kind: 'new', title: 'Initech' });
    expect(resolveSpace(choices, 'Общее')).toEqual({ kind: 'existing', id: 5, title: 'Общее' });
    expect(resolveSpace(choices, 'Общее', 'Acme')).toEqual({ kind: 'move', id: 5, title: 'Общее', folder: 'Acme' });
  });
});

describe('withRepo', () => {
  it('дописывает репозиторий, остальное не трогает', () => {
    const result = withRepo({ ...RAW, mapping: MAPPING }, { name: 'acme-bot', label: 'Acme-bot', lane: 'Бот' });
    expect(result).toMatchObject({ mapping: MAPPING, title: 'Acme' });
    expect((result as { repos: unknown[] }).repos.at(-1)).toEqual({ name: 'acme-bot', label: 'Acme-bot', lane: 'Бот' });
  });

  it('повтор имени или подписи — отказ', () => {
    expect(withRepo(RAW, { name: 'acme-app', label: 'Другое' })).toHaveProperty('error');
    expect(withRepo(RAW, { name: 'acme-bot', label: 'acme-APP' })).toHaveProperty('error');
  });
});

describe('structureGaps', () => {
  it('без маппинга — заводить всё; с полным — пусто', () => {
    expect(structureGaps(loaded(RAW))).toHaveLength(1);
    expect(structureGaps(loaded({ ...RAW, mapping: MAPPING }))).toEqual([]);
  });

  it('репозиторий, добавленный после setup, — нет варианта поля и дорожки', () => {
    const raw = withRepo({ ...RAW, mapping: MAPPING }, { name: 'acme-bot', label: 'Acme-bot', lane: 'Бот' }) as Record<string, unknown>;
    expect(structureGaps(loaded(raw))).toEqual(['вариант «Acme-bot» поля «Репозиторий Acme»', 'дорожка «Бот»']);
  });

  it('включённые «Находки» без колонки', () => {
    const raw = { ...RAW, kaiten: { ...(RAW.kaiten as object), found: {} }, mapping: MAPPING };
    expect(structureGaps(loaded(raw))).toEqual(['колонка «Находки»']);
  });
});

describe('projectSteps', () => {
  it('нет kaiten.json — начать с --init', () => {
    expect(next(facts({ config: { state: 'missing' }, tasks: null }))).toContain('pnpm run project --init "/work/acme-tasks"');
  });

  it('структуры нет — setup, и только после «да» владельца', () => {
    const text = next(facts({ config: { state: 'ok', loaded: loaded(RAW) } }));
    expect(text).toContain('pnpm run setup --tasks "/work/acme-tasks"');
    expect(text).toContain('после его «да»');
  });

  it('id записаны, но не отправлены — следующий шаг git', () => {
    expect(next(facts({ git: { repo: true, origin: TASKS_URL, configDirty: true, unpushed: 0 } }))).toContain('git add kaiten.json');
    expect(next(facts({ git: { repo: true, origin: TASKS_URL, configDirty: false, unpushed: 1 } }))).toContain('git push');
    expect(next(facts({ git: { repo: true, origin: TASKS_URL, configDirty: false, unpushed: null } }))).toContain('git push -u origin');
  });

  it('репозиторий кода не назван — шаг открыт, с командой подключения', () => {
    const steps = projectSteps(facts({ code: [connected('acme-app')] }));
    expect(steps.find((s) => s.level === 'todo')?.what).toBe('репозиторий кода acme-site: не проверен');
    expect(next(facts({ code: [connected('acme-app')] }))).toContain('--repo acme-site');
  });

  it('репозиторий кода без .kaiten — подсказка называет единственный свободный продукт', () => {
    const steps = projectSteps(facts({ code: [connected('acme-app'), { dir: '/code/site', projectFile: { missing: true }, skill: 'missing', rules: 'missing' }] }));
    expect(steps.find((s) => s.level === 'fail')?.fix?.[0]).toContain('pnpm run connect-repo "/code/site" --tasks "/work/acme-tasks" --repo acme-site');
    expect(steps.some((s) => s.level === 'todo')).toBe(false);
  });

  it('устаревший скилл и чужой репозиторий задач — не «подключён»', () => {
    const stale = projectSteps(facts({ code: [{ ...connected('acme-app'), skill: 'stale' }, connected('acme-site')] }));
    expect(stale.find((s) => s.level === 'fail')?.what).toBe('репозиторий кода acme-app: скилл устарел');
    const other = projectSteps(facts({ code: [{ ...connected('acme-app'), projectFile: { file: { tasks: 'https://github.com/acme-org/other.git', repo: 'acme-app' } } }, connected('acme-site')] }));
    expect(other.find((s) => s.level === 'fail')?.what).toContain('другой репозиторий задач');
  });

  it('задачи без карточек — первая заливка по адресу репозитория задач', () => {
    const text = next(facts({ tasks: { total: 5, openWithoutCard: 3 } }));
    expect(text).toContain(`pnpm run kaiten-sync --tasks ${TASKS_URL} --first-load`);
    expect(text).toContain('после его «да»');
  });

  it('команда — только у следующего шага: остальные ждут очереди', () => {
    const lines = formatSteps(projectSteps(facts({ config: { state: 'ok', loaded: loaded(RAW) }, tasks: { total: 5, openWithoutCard: 3 } })));
    expect(lines.filter((l) => l.includes('pnpm run'))).toEqual([expect.stringContaining('pnpm run setup'), expect.stringContaining('снова pnpm run project')]);
  });

  it('всё сделано — проект подключён; предупреждения шаг не открывают', () => {
    const lines = formatSteps(projectSteps(facts({ lint: false })));
    expect(lines.at(-1)).toContain('Проект подключён');
    expect(lines.some((l) => l.startsWith('! проверки формата задач'))).toBe(true);
  });

  it('свой сервер без хостинга — отказ с тем, что указать', () => {
    const raw = { ...RAW, tasksRepo: { name: 'acme-tasks', url: 'https://git.example.com/acme/acme-tasks.git' }, mapping: MAPPING };
    // Описание проекта читается (хостинг проверяет шаг, а не схема).
    expect(next(facts({ config: { state: 'ok', loaded: loaded(raw) } }))).toContain('"hosting"');
  });
});

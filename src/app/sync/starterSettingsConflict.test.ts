import { expect, it } from 'vitest';
import { matchesSavedStarterSettings } from './starterSettingsConflict';

const starter = {id: 'project-pocket-phone-starter', title: 'starter', updatedAt: 1, createdAt: 0, tags: ['fixture']};
const manual = {id: 'custom', title: 'manual', updatedAt: 2, createdAt: 0};

it('settles old automatic timestamps and ordering while preserving real offline edits', () => {
  const saved = [manual, starter];
  expect(matchesSavedStarterSettings('roomProjects', [{...starter, updatedAt: 5}, manual], saved)).toBe(true);
  for (const local of [[{...starter, title: 'new title'}, manual], [starter], [starter, starter],
    [starter, {...manual, updatedAt: 3}], [{...starter, tags: []}, manual], [starter, manual, {...manual,id:'extra'}]]) {
    expect(matchesSavedStarterSettings('roomProjects', local, saved)).toBe(false);
  }
  const file = {id:'file-pocket-phone-app', content:'fixture', updatedAt:1};
  expect(matchesSavedStarterSettings('projectFiles', [{...file, updatedAt: 10}], [file])).toBe(true);
  expect(matchesSavedStarterSettings('projectFiles', [{...file, content:'modified locally'}], [file])).toBe(false);
  expect(matchesSavedStarterSettings('providers', [file], [file])).toBe(false);
});

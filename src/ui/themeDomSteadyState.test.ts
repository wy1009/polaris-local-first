import { describe, expect, it } from 'vitest';
import { wrapThemeCssLayer } from '../engines/themeCssLayerBlocks';
import { migratePersistedThemeState } from '../stores/spaceStoreThemePersistence';
import { buildThemeDomSnapshot } from './themeDomSteadyState';

describe('composer layout in saved themes', () => {
  const rule = '.chat-box .chat-box-main textarea { padding: 3px 10px; border: none; }';

  it.each([rule, wrapThemeCssLayer('creative-raw-css', rule)])(
    'applies the saved custom CSS to the composer',
    (css) => {
      const theme = migratePersistedThemeState({ customCSS: css });
      const { customCss, generatedCss } = buildThemeDomSnapshot({ ...theme, generatedCSS: css });
      expect(customCss).toContain(rule);
      expect(generatedCss).toContain('border: none;');
      expect(generatedCss).not.toContain('padding:');
    }
  );
});

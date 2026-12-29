module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'jsdom',
  roots: ['<rootDir>/frontend'],
  testMatch: [
    '<rootDir>/frontend/**/__tests__/**/*.{test,spec}.{js,jsx,ts,tsx}',
    '<rootDir>/frontend/**/*.(test|spec).{js,jsx,ts,tsx}'
  ],
  transform: {
    // ES-module packages (see transformIgnorePatterns) only need their
    // imports rewritten. babel.config.js is skipped for them: its React
    // Refresh plugin refuses to run under NODE_ENV=test.
    '/node_modules/.+\\.js$': [
      'babel-jest',
      {
        babelrc: false,
        configFile: false,
        presets: [['@babel/preset-env', { targets: { node: 'current' } }]]
      }
    ],
    '^.+\\.(ts|tsx)$': 'ts-jest',
    '^.+\\.(js|jsx)$': 'babel-jest'
  },
  // react-markdown and the unified packages under it ship only ES modules,
  // so Babel has to transform them for tests that render real markdown.
  transformIgnorePatterns: [
    '/node_modules/(?!(react-markdown|remark-.*|rehype-.*|unified|unist-.*|mdast-.*|hast-.*|micromark.*|vfile.*|bail|ccount|character-entities.*|comma-separated-tokens|decode-named-character-reference|devlop|escape-string-regexp|estree-util-is-identifier-name|html-url-attributes|is-plain-obj|longest-streak|lowlight|markdown-table|property-information|space-separated-tokens|stringify-entities|trim-lines|trough|zwitch)/)',
    // Plain CommonJS shared with tailwind.config.js, nothing to transform.
    '<rootDir>/tailwind.palettes.js'
  ],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json'],
  setupFilesAfterEnv: ['<rootDir>/frontend/__tests__/setup.ts'],
  moduleNameMapper: {
    '\\.(css|less|scss|sass)$': 'identity-obj-proxy',
    '^@/(.*)$': '<rootDir>/frontend/$1'
  },
  collectCoverageFrom: [
    'frontend/**/*.{ts,tsx}',
    '!frontend/**/*.d.ts',
    '!frontend/index.tsx',
    '!frontend/**/__tests__/**',
    '!frontend/**/node_modules/**'
  ],
  coverageDirectory: 'coverage-frontend',
  coverageReporters: ['text', 'lcov', 'html']
};
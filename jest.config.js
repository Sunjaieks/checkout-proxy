module.exports = {
    testEnvironment: 'node',

    // Only discover tests and build the module map under src/.
    roots: ['<rootDir>/src'],

    // Transform configuration
    transform: {
        '^.+\\.js$': 'babel-jest'
    },

    // Module file extensions
    moduleFileExtensions: ['js', 'json'],

    // Test file patterns - standard Jest patterns
    testMatch: ['**/__tests__/**/*.test.js', '**/?(*.)+(spec|test).js'],

    // Coverage configuration
    collectCoverageFrom: ['src/**/*.js', '!src/**/*.test.js', '!src/**/__tests__/**', '!src/**/*.spec.js'],

    // Transform ignore patterns (@exodus/bytes ships ES modules only)
    transformIgnorePatterns: ['node_modules/(?!(@exodus/bytes/|.*\\.mjs$))'],

    // Test timeout (useful for integration tests)
    testTimeout: 10000,

    // Clear mocks between tests
    clearMocks: true,

    // Restore mocks after each test
    restoreMocks: true
};

module.exports = {
  testEnvironment: "node",
  testMatch: ["**/src/test/**/*.test.ts"],
  // The compiled output mirrors src/ — without this, jest picks up a second
  // copy of the vscode mock from out/ and the mock state gets split in two.
  modulePathIgnorePatterns: ["<rootDir>/out/"],
  moduleNameMapper: {
    "^vscode$": "<rootDir>/src/test/__mocks__/vscode.ts",
  },
  transform: {
    "^.+\\.ts$": ["ts-jest", { diagnostics: { ignoreCodes: [151002] } }],
  },
};

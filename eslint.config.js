import tseslint from "typescript-eslint";

export default tseslint.config(
	{ ignores: ["node_modules/", "docs/"] },

	// The extension and scripts: type-aware rules (floating promises, unsafe `any`, and so on).
	{
		files: ["extensions/**/*.ts", "scripts/**/*.ts"],
		extends: [...tseslint.configs.recommendedTypeChecked],
		languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
		rules: {
			"@typescript-eslint/consistent-type-imports": "error",
			"@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
		},
	},

	// The tests build fakes of pi and fetch, so `any` and casts are expected there.
	{
		files: ["tests/**/*.ts"],
		extends: [...tseslint.configs.recommended],
		rules: {
			"@typescript-eslint/no-explicit-any": "off",
			"@typescript-eslint/consistent-type-imports": "error",
			"@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
		},
	},
);

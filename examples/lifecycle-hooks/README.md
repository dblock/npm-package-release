# Lifecycle Hook Example

One [workflow builder](workflow.js) serves both the production [configuration](npr.config.js) and its [release tests](release.test.js). It updates this README during trusted prepare/next staging, manages changelog contribution prompts, and checks the installed archive's API and README before publication.

## Release Status

Documentation for version 0.1.0.

## Usage

Install `npm-package-release@0.1.0` as a locked development dependency, copy the configuration and workflow files, and adapt the API checks and README wording. Your package needs a numeric version, a public entry point, and a GitHub repository URL, and must include `index.js` and `README.md`. The [check](check.js) verifies the README against the manifest; reuse it or replace it with your own validation.

Keep meaningful notes and the configured prompts in the [changelog](CHANGELOG.md). Copying the example does not configure credentials; follow [Trusted Publishing setup](../../docs/usage.md#new-project-setup) before publishing.

## Tests

Run `node --test examples/lifecycle-hooks/release.test.js` from this repository or the installed package directory. The tests import the same workflow builder, copy the example files without Git metadata, and use local publication and hosting from `npm-package-release/testing`; the fixture's test command runs only `check.js`. Its Git remote and archives are temporary and removed after each test.

The tests cover the README at the release tag, the next-development README and categories, the exact installed archive, failed publication, and repeated operations. Test adapters replace services explicitly; they do not sandbox custom callbacks. See [Testing Custom Workflows](../../docs/testing.md).

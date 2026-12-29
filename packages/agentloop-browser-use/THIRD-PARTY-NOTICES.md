# Third-party components

The plugin adapter is Apache-2.0 under this repository's license. It imports (does not vendor or alter) browser-use 0.13.14, MIT, fixed source commit `2cc71890e65056b67fdb29d98bb407749c15bb08`, and cdp-use 1.4.5. Browser-use's MIT notice is included in `requirements/browser-use-LICENSE`.

The macOS arm64/Python 3.12 lock contains exact versions and distribution hashes for 107 installed distributions. This development task generated `verification/browser-use-20261228/dependency-inventory.json` with installed license expressions/classifiers. Metadata inventory is not a complete redistribution review: each packaged wheel's notice files must still accompany a production offline resource bundle. Browser-use 1.0.12 was inspected but is not used by this adapter.

Official sources: https://github.com/browser-use/browser-use/tree/0.13.14 and https://pypi.org/project/browser-use/0.13.14/ . No browser-use dependency is added to the kernel or Desktop's existing Python requirements.

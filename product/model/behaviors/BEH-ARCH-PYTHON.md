---
markset: true
intentset:
  spec: '0.4'
  profile: intentset/behavior/0.4
  id: BEH-ARCH-PYTHON
  type: behavior
  title: The architecture check reads a Python codebase from its source and pyproject.toml, and runs none of it
  status: draft
  delivery: built
  owner: maintainers
  visibility: public
  audiences: [engineering, product]
  revision: 2
  parent: CAP-ARCHITECTURE
  links:
    governedBy: [RULE-READ-ONLY-CHECKS, RULE-DETERMINISTIC, RULE-UNRESOLVED-NOT-PASS]
  availability:
    products: [PRD-INTENTSET]
    releases: [v0.1-draft]
    roles: [developer]
    editions: [open-source]
    flags: []
---

# The architecture check reads a Python codebase from its source and pyproject.toml, and runs none of it

## Behavior

Under a profile whose language is `python`, such as the shipped `intentset/python/1`, `intentset architecture check` reads each `.py` file with a scanner of its own: `import` and `from ... import` statements in every form, bracketed and backslash-joined, at module level and inside functions, classes, `try` and `if` blocks, with an import under `if TYPE_CHECKING:` read as type-only, and never the text of a string, a docstring, an f-string or a comment. It finds each module under the source roots `pyproject.toml` states (setuptools, Poetry, Hatch and PDM settings), else the `src` layout, else the profile's source roots, through packages and namespace packages; a module path found under no root is a package outside the tree, matched by patterns as a path. The portable rules then judge the tree as they judge any other, a name through however many `__init__.py` files to the file that defines it.

## Preconditions

A profile that names the language. The reader runs no interpreter, package manager or build tool, and does not read `setup.py`.

## Outcomes

Success: the imports of a Python tree are judged by VSA003 to VSA006, VSA009, VSA015, VSA016 and REG001. Failure, as a warning and never a pass: `importlib.import_module` and `__import__`, a relative import that names no file or climbs past the top of the tree, and a star import of a module whose names are computed are each PY001 and listed as not checked. A source root nothing states is tried last as a guess, and references found under one, or read as outside packages while a package of that name sits under a directory nothing roots, are PY002, once for each directory. A `pyproject.toml` that does not read, and a `setup.py` that may state a root, are listed as notes.

## Sources

- `spec/profile-python-0.4.md`, `spec/profile-contract.md` §6 and ADR 0030.

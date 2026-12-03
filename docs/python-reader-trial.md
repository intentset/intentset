# The Python reader, tried on open-source code

**2026-12-02.** Before the Python reader was merged (ADR 0030, #158) it was run over six open-source Python projects
of different layouts, to see what it resolves, what it reports, and where it is wrong. This note is about Intentset's
reader. It says nothing about the projects, which were read as data at the commits below: nothing of theirs was run,
built or installed, and none of their code is in this repository.

## What was measured

For each project the reader read every `.py` file and `pyproject.toml`, with the plain Python profile's source roots.
A reference is one module an `import` or `from ... import` statement names. The numbers are from the reader as merged.

| Project (commit) | Layout | Files | References | Inside the tree | Outside packages | PY001 | PY002 |
|---|---|---|---|---|---|---|---|
| Flask (`49943b5a94`) | `src`, Flit | 83 | 675 | 45.8% | 54.2% | 2 | 4 |
| FastAPI (`0f7b6fd38a`) | flat, PDM backend | 1,233 | 4,284 | 44.8% | 55.2% | 176 | 1 |
| Django (`5b0c26e7f6`) | flat, setuptools | 2,943 | 12,410 | 75.4% | 24.6% | 82 | 4 |
| Hatch (`893fa13ccd`) | two projects in one repository, Hatch | 408 | 2,013 | 49.8% | 50.2% | 3 | 2 |
| Poetry (`3cc663a738`) | `src`, Poetry, a top-level name shared with another distribution | 452 | 4,331 | 34.7% | 65.3% | 2 | 1 |
| jaraco.functools (`c675099fbf`) | flat, a namespace package | 4 | 29 | 6.9% | 93.1% | 0 | 1 |

The PY001 warnings are almost all `importlib.import_module(...)` and `__import__(...)`: all 176 of FastAPI's and 80 of
Django's 82. The rest are two star imports of modules whose `__all__` is computed, and one relative import a test
fixture breaks on purpose. The PY002 warnings are guessed roots (a flat layout nothing states) and helper packages
under directories a test runner adds to the path.

## What a hand check of 194 references found

Between 29 and 34 references of each project were taken at even intervals, and each was checked by reading the
statement and the tree. Three errors were found, in the sample and in the warnings, and each is fixed with a
conformance case over an invented tree:

1. **A package importing its own submodule was read as importing itself.** `from . import json` in a package's
   `__init__.py` binds `json` there, and the reader took that binding for a name the package defines. Two of the 194
   sampled references were wrong this way. Case: "a package that imports its own submodule does not make the
   submodule a name of its own".
2. **A module was looked for by its first name only.** Where two roots each held a package of the same first name,
   the first root won and the rest of the path was not found there: about 300 references in one project. A module is
   now looked for by its whole path under each root. Case: "a module is looked for by its whole path under each
   root, not by its first name".
3. **A guessed directory of one project was used for another's files.** A nested project's directory held a module
   named like an installed package, and an import elsewhere resolved to it. A guessed project directory now applies
   only to the files under it. Case: "a guessed project directory is on the path of that project's files only".

Three decisions came from what the warnings showed:

- **A module path no root holds is a package outside the tree, with no warning**, even where its first name is in the
  tree. One project had about 370 references to another distribution that shares its top-level name; reporting each
  as a module that leads to no file was noise about something that is not in the repository.
- **A directory named for a standard-library module is not reported** as the tree's own package that an import
  missed.
- **setuptools told to find packages, and not where, states the project's own directory**, so a flat layout
  configured that way is not a guess.

After the fixes the samples were drawn again: no sampled reference was resolved wrongly, and none was read as outside
the tree when it was the project's own.

## What the trial did not show

No construct common in these projects needs a parser. The reader's stated limits (specification §6) held: dynamic
imports are reported and not followed, and what a test runner adds to the path is not known, which is where most of
the PY002 warnings come from. The projects are libraries and frameworks; none is an application laid out in slices,
so the trial says nothing about how the layer rules read on real application code.

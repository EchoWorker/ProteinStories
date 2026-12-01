# Contributing

## Add a story

1. Write the story in BioStudio and check it plays. Keep every structure file next to the `.mvsj` and reference it by a relative file name (for example `"uri": "1UBQ.cif"`), never a URL.
2. Create `entries/<id>/`, where `<id>` is the PDB ID in lower case (`entries/1ubq/`), containing:
   - `story.mvsj`: the story;
   - the structure files it references;
   - `entry.json`, for example:

     ```json
     {
       "id": "1UBQ",
       "version": 1,
       "title": { "zh-CN": "泛素", "en": "Ubiquitin" },
       "summary": { "zh-CN": "一句话介绍。", "en": "One-line summary." },
       "category": "protein",
       "tags": ["beginner"],
       "difficulty": 1,
       "structure": { "method": "X-ray", "resolution": 1.8, "organism": "Homo sapiens" },
       "updatedAt": "2026-12-01"
     }
     ```

     The schema is `schemas/entry.schema.json`. `category` and every tag must exist in `taxonomy.json`; add new ones there first. Set `"draft": true` to keep an entry out of the catalog while you work on it (it is still validated).
3. Run `npm ci && npm test && npm run build`. The build reports every problem it finds.
4. Open a pull request. The `validate` check must pass.

## Update a story

Change the files and **raise `version` in `entry.json` by 1**. The build refuses changed content under an already-published version, because clients use the version to decide whether to offer an update.

## Rules the build enforces

- `story.mvsj` is valid MolViewSpec (checked with the same Mol* version BioStudio uses), a multi-scene story, and every scene has `metadata.title`.
- Every reference is a local relative path (ASCII letters, digits, `.` `_` `-` `/`, no `..`) to a file in the entry folder.
- Each file is at most 25 MB; each packed story at most 50 MB. For large structures use `.bcif` or keep only the chains the story needs.
- IDs are unique; the folder name is the lower-case ID.
- `version` never goes down.

## Text and licensing

By contributing a story you agree to license it under CC BY-NC-SA 4.0 (see LICENSE). Structure files must come from the PDB (CC0); cite the structure paper in `NOTICE` when you add an entry. Do not add images or text you do not have the right to relicense.

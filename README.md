# ProteinStories

Guided 3D walkthroughs of protein structures, played in [BioStudio](https://github.com/EchoWorker/BioStudio). Each story is a sequence of scenes (camera, coloring, labels, narration) built on a real PDB structure, written in [MolViewSpec](https://molstar.org/mol-view-spec/).

BioStudio's **蛋白讲解 / Protein Stories** panel lists everything published here. Picking a story downloads it, unpacks it into a folder on your computer and opens it in the story player; the AI chat for that story works in the same folder.

## Stories

| ID | Story | Scenes |
|---|---|---|
| 4INS | Insulin / 胰岛素 | 4 |
| 1VII | Villin headpiece subdomain / 绒毛蛋白头部结构域 | 6 |

## How publishing works

```
entries/<id>/          source of one story (entry.json, story.mvsj, structure files)
taxonomy.json          categories and tags
schemas/               catalog and entry JSON Schemas, plus shared protocol test cases
scripts/build.mjs      validate, pack, compare with what is published, write the catalog
```

On every push to `main`, the `publish` workflow:

1. validates every entry (schema, MolViewSpec, every scene titled, all files local and within size limits);
2. packs each story into a deterministic `.mvsx` (same content, same bytes, same sha256);
3. compares with the published catalog: only entries whose `version` went up are published, and changing content without raising the version fails the build;
4. creates one prerelease per entry version, tag `<ID>-v<version>`, and checks the uploaded file's hash;
5. only then replaces `catalog.json` in the `catalog` release.

If anything fails, nothing new is published and the previous catalog stays in place. Pull requests run the same checks without publishing.

Clients read:

- catalog: `https://github.com/EchoWorker/ProteinStories/releases/download/catalog/catalog.json`
- a story: `https://github.com/EchoWorker/ProteinStories/releases/download/<ID>-v<version>/<ID>.mvsx`

## Develop

```sh
npm ci
npm test                 # build and protocol tests
npm run build            # writes dist/catalog.json, dist/packages/, dist/plan.json
```

See [CONTRIBUTING.md](CONTRIBUTING.md) to add or update a story.

## License

Story content is **CC BY-NC-SA 4.0** ([LICENSE-CONTENT](LICENSE-CONTENT)): free to share and adapt for non-commercial use, with attribution, under the same license. Scripts and schemas are MIT. Structure files come from the wwPDB under CC0; see [LICENSE](LICENSE) and [NOTICE](NOTICE).

# peerjet

## Development

```sh
npm ci
pre-commit install
npm test
npm run coverage
npm run lint
npm run knip
```

`tsc` compiles `src/` to `dist/`, and `node --test` runs the compiled `*.test.js` files. The package does not ship the
test files.

## Release

The `version` field in `package.json` is the single source of the version. A pushed tag `v<version>` starts the release
workflow.

```sh
version=$(npm version patch --no-git-tag-version | tr -d v)
git commit -am "Release $version"
git tag "v$version"
git push --atomic origin main "v$version"
```

A version is `MAJOR.MINOR.PATCH` in digits only, such as `1.4.2`. The release workflow ignores other tags and rejects
other versions.

The release workflow runs CI, checks that the tag names the package version, builds the package tarball with `npm pack`,
and creates a GitHub release with it.

The workflow publishes to npm only when the repository variable `NPM_PUBLISH` is `true`. Before that, publish the
package once by hand with `npm ci && npm run build && npm publish --access public`. Then register this repository as a
trusted publisher of the package on npmjs.com, with the workflow `release.yml` and the environment `npm`.

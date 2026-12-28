# Release process

## Prepare a Town release

Update [the release plan](../scripts/release-plan.ts) in the release pull request.
Record the previous and target tags, user-facing changes, and new migrations in order.
For each migration, state its target database, apply conditions and rollback behaviour.
Do not include environment values or credentials.

Use Node.js 22.18 or newer and a checkout with release history and tags.

```sh
npm run release:verify
npm run --silent release:notes
```

The verifier rejects undeclared migrations and changes to released migrations.
For stable releases, the workflow matches the tag to the plan and writes the release notes.
After the push, the workflow records the source commit and the digest-qualified image reference in its summary.
Pre-release tags build images but do not publish release notes. Tags with build metadata are not supported.

The notes for `v1.3.0` are recorded after the image release. Render them from a revision that contains the plan.
For later releases, check out the release tag. Set `TAG` to that tag.
Run `npm run --silent release:notes -- "$TAG"` to render the tagged notes.
Without a tag, the output is a draft.

## Hand off the image

Give [helm-charts](https://github.com/gobackto-work/helm-charts) the image reference, source commit and migration notes.
The [account store contract](account-store.md#apply-and-verify) defines how to apply Town migrations.
The image release does not apply migrations or approve a platform deployment.

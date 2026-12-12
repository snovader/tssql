// The process that TypeScript starts, as the manifest's `exec` names it. The
// manifest is published as it is, so the process starts here, and `#main`
// is the source in the workspace, and the build where the package is
// installed: Yarn packs the package with the imports of its publishConfig.
// oxlint-disable-next-line import/no-unassigned-import -- the process is what the module does when imported
import '#main';

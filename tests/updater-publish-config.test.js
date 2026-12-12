// node --test tests/updater-publish-config.test.js
// Valida la configuración de publicación puente a S3 + CloudFront:
// - package.json: build.publish[0] generic (updates.titanio-pos.com/electron),
//   build.publish[1] github (puente para cajas <= 1.0.287), artefactos con ${version}.
// - buildspec.yml: estructura YAML válida, orden atómico de subida a S3
//   (inmutables -> Setup.exe -> latest.yml -> CloudFront invalidation),
//   aislamiento `& { $ErrorActionPreference = 'Stop' }` y validación AST PowerShell.
// - main.js: UPDATER_FEED_URL apuntando a updates.titanio-pos.com/electron.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

/**
 * Extrae los bloques escalares `- |` de `commands:` en buildspec.yml preservando
 * la fase a la que pertenecen y validando que la indentación sea consistente.
 */
function extractBuildspecCommandBlocks(yamlText) {
  const lines = yamlText.replace(/^\uFEFF/, '').split(/\r?\n/);
  let currentPhase = null;
  const blocks = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*#/.test(line) || line.trim() === '') continue;

    const phaseMatch = line.match(/^  (install|pre_build|build|post_build):\s*$/);
    if (phaseMatch) {
      currentPhase = phaseMatch[1];
      continue;
    }

    const blockStart = line.match(/^(\s*)- \|\s*$/);
    if (blockStart && currentPhase) {
      const markerIndent = blockStart[1].length;
      const bodyLines = [];
      let contentIndent = null;
      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j];
        if (next.trim() === '') {
          bodyLines.push('');
          j += 1;
          continue;
        }
        const indent = next.match(/^(\s*)/)[1].length;
        if (indent <= markerIndent) break;
        if (contentIndent === null) contentIndent = indent;
        assert.ok(
          indent >= contentIndent,
          `Indentación YAML inconsistente en buildspec.yml línea ${j + 1}`,
        );
        bodyLines.push(next.slice(contentIndent));
        j += 1;
      }
      blocks.push({
        phase: currentPhase,
        startLine: i + 1,
        script: bodyLines.join('\n').trim(),
      });
      i = j - 1;
    }
  }
  return blocks;
}

test('package.json define publish puente [generic S3 CDN, github] y artefactos versionados', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8').replace(/^\uFEFF/, '');
  const pkg = JSON.parse(raw);

  assert.ok(Array.isArray(pkg.build.publish), 'build.publish debe ser un array');
  assert.equal(pkg.build.publish.length, 2, 'build.publish debe tener exactamente 2 proveedores en la versión puente');

  assert.deepEqual(pkg.build.publish[0], {
    provider: 'generic',
    url: 'https://updates.titanio-pos.com/electron',
  });
  assert.deepEqual(pkg.build.publish[1], {
    provider: 'github',
    owner: 'ospinosystems',
    repo: 'electron-wrapper-titaniopos',
    releaseType: 'release',
  });

  assert.equal(pkg.build.nsis.artifactName, 'TitanioPOS-Setup-${version}.${ext}');
  assert.equal(pkg.build.portable.artifactName, 'TitanioPOS-Portable-${version}.${ext}');
  assert.ok(pkg.build.nsis.artifactName.includes('${version}'));
  assert.ok(pkg.build.portable.artifactName.includes('${version}'));
});

test('buildspec.yml sube inmutables antes que latest.yml (no-cache) e invalida CloudFront', () => {
  const yamlText = fs.readFileSync(path.join(ROOT, 'buildspec.yml'), 'utf8');
  assert.match(yamlText, /^version:\s*0\.2\b/m);
  assert.match(yamlText, /^phases:\s*$/m);

  const blocks = extractBuildspecCommandBlocks(yamlText);
  assert.ok(blocks.length >= 6, `Se esperaban >= 6 bloques de comandos, encontrados ${blocks.length}`);

  // Cada bloque debe aislar $ErrorActionPreference = 'Stop' dentro de & { ... }
  for (const b of blocks) {
    assert.match(b.script, /^&\s*\{/, `Bloque de ${b.phase} (línea ${b.startLine}) debe abrir con & {`);
    assert.match(b.script, /\$ErrorActionPreference\s*=\s*'Stop'/, `Bloque de ${b.phase} (línea ${b.startLine}) debe fijar $ErrorActionPreference = 'Stop'`);
    assert.match(b.script, /\}\s*$/, `Bloque de ${b.phase} (línea ${b.startLine}) debe cerrar con }`);
  }

  const postBuildBlocks = blocks.filter((b) => b.phase === 'post_build');
  assert.ok(postBuildBlocks.length >= 1, 'post_build debe tener bloques de publicación');

  const s3Block = postBuildBlocks.find((b) => b.script.includes('UPDATES_BUCKET'));
  assert.ok(s3Block, 'post_build debe contener el bloque de publicación a UPDATES_BUCKET');
  const s = s3Block.script;

  // Ubicación de aws.exe con fallback estándar
  assert.match(s, /Get-Command\s+aws/);
  assert.match(s, /C:\\Program Files\\Amazon\\AWSCLIV2\\aws\.exe/);

  // Cache-Control inmutable y no-cache
  assert.match(s, /public,\s*max-age=31536000,\s*immutable/);
  assert.match(s, /no-cache,\s*no-store,\s*must-revalidate/);

  // Orden estricto: artefactos versionados y Setup.exe fijo ANTES de latest.yml
  const idxSetupVer = s.indexOf('s3://$bucket/electron/TitanioPOS-Setup-$version.exe');
  const idxBlockmap = s.indexOf('s3://$bucket/electron/TitanioPOS-Setup-$version.exe.blockmap');
  const idxPortable = s.indexOf('s3://$bucket/electron/TitanioPOS-Portable-$version.exe');
  const idxZip = s.indexOf('s3://$bucket/electron/$($zip.Name)');
  const idxSetupFixed = s.indexOf('s3://$bucket/electron/TitanioPOS-Setup.exe');
  const idxLatest = s.indexOf('s3://$bucket/electron/latest.yml');
  const idxCf = s.indexOf('cloudfront create-invalidation');

  for (const [label, idx] of [
    ['Setup-$version.exe', idxSetupVer],
    ['Setup-$version.exe.blockmap', idxBlockmap],
    ['Portable-$version.exe', idxPortable],
    ['fiscal zip', idxZip],
    ['TitanioPOS-Setup.exe', idxSetupFixed],
    ['latest.yml', idxLatest],
    ['cloudfront create-invalidation', idxCf],
  ]) {
    assert.ok(idx !== -1, `Falta paso de publicación: ${label}`);
  }

  assert.ok(idxSetupVer < idxLatest, 'Setup-$version.exe debe subirse antes que latest.yml');
  assert.ok(idxBlockmap < idxLatest, 'blockmap debe subirse antes que latest.yml');
  assert.ok(idxPortable < idxLatest, 'Portable-$version.exe debe subirse antes que latest.yml');
  assert.ok(idxZip < idxLatest, 'ZIP standalone debe subirse antes que latest.yml');
  assert.ok(idxSetupFixed < idxLatest, 'TitanioPOS-Setup.exe fijo debe subirse antes que latest.yml');
  assert.ok(idxLatest < idxCf, 'CloudFront invalidation debe ejecutarse después de subir latest.yml');

  // latest.yml lleva content-type text/yaml y no-cache
  assert.match(s, /s3:\/\/\$bucket\/electron\/latest\.yml[^\n]*--cache-control\s+\$noCache[^\n]*--content-type\s+"text\/yaml"/);

  // Invalidación CloudFront cubre /electron/latest.yml y /electron/TitanioPOS-Setup.exe
  assert.match(s, /UPDATES_CF_DIST_ID/);
  assert.match(s, /cloudfront\s+create-invalidation[^\n]*\/electron\/latest\.yml[^\n]*\/electron\/TitanioPOS-Setup\.exe/);

  // Bloque de GitHub Release conservado para la versión puente y protegido por GH_REPO/GH_TOKEN
  const ghBlock = postBuildBlocks.find((b) => b.script.includes('releases/tags/v$version'));
  assert.ok(ghBlock, 'post_build debe conservar el adjunto al GitHub Release para la versión puente');
  assert.match(ghBlock.script, /GH_REPO/);
  assert.match(ghBlock.script, /GH_TOKEN/);
});

test('todos los bloques PowerShell de buildspec.yml pasan el parser AST sin errores', { skip: process.platform !== 'win32' }, () => {
  const yamlText = fs.readFileSync(path.join(ROOT, 'buildspec.yml'), 'utf8');
  const blocks = extractBuildspecCommandBlocks(yamlText);
  assert.ok(blocks.length >= 6);

  const payload = JSON.stringify(blocks.map((b) => ({ phase: b.phase, startLine: b.startLine, script: b.script })));
  const psCheck = [
    '$items = $env:BUILDSPEC_BLOCKS_JSON | ConvertFrom-Json',
    '$allErrors = @()',
    'foreach ($item in $items) {',
    '  $tokens = $null; $errs = $null',
    '  [void][System.Management.Automation.Language.Parser]::ParseInput($item.script, [ref]$tokens, [ref]$errs)',
    '  foreach ($e in $errs) {',
    '    $allErrors += "$($item.phase):$($item.startLine): $($e.Message)"',
    '  }',
    '}',
    'if ($allErrors.Count -gt 0) { $allErrors -join "`n" | Write-Error; exit 1 }',
    'Write-Output "OK:$($items.Count)"',
  ].join('; ');

  const out = execFileSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', psCheck],
    {
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, BUILDSPEC_BLOCKS_JSON: payload },
    },
  ).trim();
  assert.equal(out, `OK:${blocks.length}`);
});

test('main.js configura UPDATER_FEED_URL hacia updates.titanio-pos.com/electron sin referenciar repos privados de GitHub', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.match(mainSrc, /const\s+UPDATER_FEED_URL\s*=\s*'https:\/\/updates\.titanio-pos\.com\/electron'/);
  assert.equal(mainSrc.includes('UPDATER_GITHUB_REPO'), false);
  assert.equal(/repositorio es privado/i.test(mainSrc), false);
});

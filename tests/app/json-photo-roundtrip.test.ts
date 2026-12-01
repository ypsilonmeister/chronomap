import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';

const jpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAACAAIBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AJ//Z';

class DataUrlReader {
  result = '';
  onloadend?: () => void;

  async readAsDataURL(blob: Blob) {
    const bytes = Buffer.from(await blob.arrayBuffer());
    this.result = `data:${blob.type};base64,${bytes.toString('base64')}`;
    this.onloadend?.();
  }
}

afterEach(() => vi.unstubAllGlobals());

it.each(['current export', 'legacy blob reference'])('reopens an imported photo after reload (%s)', async (format) => {
  vi.resetModules();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('FileReader', DataUrlReader);

  const { store } = await import('../../src/app/store');
  const { getDB } = await import('../../src/data/database');
  const { saveImage } = await import('../../src/data/image-repo');
  const { updateNode } = await import('../../src/data/node-repo');
  const { ExportImportController } = await import('../../src/ui/export-import-controller');

  const sourcePageId = await store.createPage('Photo');
  const [sourceNode] = store.getState().nodes;
  const imageId = `img-${sourceNode.id}`;
  const photo = Buffer.from(jpeg, 'base64');
  await saveImage(imageId, new Blob([photo], { type: 'image/jpeg' }));
  await updateNode(sourceNode.id, {
    media: { ...sourceNode.media, hasImage: true, imageRef: imageId }
  });
  await store.reloadPageData(sourcePageId);
  const sourceUrl = store.getState().nodes[0].media.imageRef;
  expect(sourceUrl).toMatch(/^blob:/);

  const download = { href: '', click: vi.fn() };
  vi.stubGlobal('document', {
    getElementById: () => null,
    createElement: () => download
  });
  const controller = new ExportImportController({} as ConstructorParameters<typeof ExportImportController>[0]);
  await controller['handleExportJSON']();
  expect(download.click).toHaveBeenCalledOnce();
  const json = await (await fetch(download.href)).text();
  const exported = JSON.parse(json);
  expect(exported.images).toEqual([{ id: imageId, data: jpeg }]);
  expect(store.getState().nodes[0].media.imageRef).toBe(sourceUrl);

  // Crossing profiles loses access to the source document's object URLs and database.
  URL.revokeObjectURL(sourceUrl);
  URL.revokeObjectURL(download.href);
  (await getDB()).close();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.resetModules();

  const { store: destination, AppStore } = await import('../../src/app/store');
  const { getDB: getDestinationDB } = await import('../../src/data/database');
  const { getAllImageKeys } = await import('../../src/data/image-repo');
  expect(await getAllImageKeys()).toEqual([]);
  if (format === 'legacy blob reference') exported.nodes[0].media.imageRef = sourceUrl;
  const importedPageId = await destination.importPage(format === 'current export' ? json : JSON.stringify(exported));

  const reloaded = new AppStore();
  await reloaded.initialize();
  const [importedNode] = reloaded.getState().nodes;
  expect(reloaded.getState().currentPageId).toBe(importedPageId);
  expect(importedNode.id).not.toBe(sourceNode.id);
  expect(await getAllImageKeys()).toEqual([`img-${importedNode.id}`]);
  const importedUrl = importedNode.media.imageRef;
  try {
    expect(importedUrl).toMatch(/^blob:/);
    expect(importedUrl).not.toBe(sourceUrl);
    expect(Buffer.from(await (await fetch(importedUrl)).arrayBuffer())).toEqual(photo);
    if (format === 'current export') expect(exported.nodes[0].media.imageRef).toBe(imageId);
  } finally {
    URL.revokeObjectURL(importedUrl);
    URL.revokeObjectURL(destination.getState().nodes[0].media.imageRef);
    (await getDestinationDB()).close();
  }
});

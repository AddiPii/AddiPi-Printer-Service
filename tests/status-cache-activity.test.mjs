import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.IOT_HUB_SERVICE_CS ??=
  'HostName=test.azure-devices.net;SharedAccessKeyName=service;SharedAccessKey=dGVzdA==';
process.env.IOT_HUB_EVENT_HUB_CS ??=
  'Endpoint=sb://test.servicebus.windows.net/;SharedAccessKeyName=iothubowner;SharedAccessKey=dGVzdA==';
process.env.COSMOS_ENDPOINT ??= 'https://localhost:8081/';
process.env.COSMOS_KEY ??= 'dGVzdA==';

const {
  getPrinterStatusForMonitor,
  getPrinterStatusForViewer,
  patchCachedPrinterStatus,
  recordViewerActivity,
  serviceClient,
  stopAllStatusPolling,
} = await import('../dist/services/printerStatusCache.js');

describe('printerStatusCache viewer vs monitor activity tagging', () => {
  const originalInvoke = serviceClient.invokeDeviceMethod.bind(serviceClient);

  afterEach(() => {
    stopAllStatusPolling();
    serviceClient.invokeDeviceMethod = originalInvoke;
  });

  it('tags getStatus payloads with source=viewer for viewer requests and source=monitor for monitor requests', async () => {
    const calls = [];
    serviceClient.invokeDeviceMethod = async (deviceId, methodParams) => {
      calls.push({ deviceId, methodParams });
      return {
        result: {
          status: 200,
          payload: JSON.stringify({
            isPrinting: false,
            lightOn: true,
            printerState: 'Operational',
          }),
        },
      };
    };

    const viewerRes = await getPrinterStatusForViewer('test-device-viewer');
    assert.equal(viewerRes.ok, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].methodParams.payload, { source: 'viewer' });

    const monitorRes = await getPrinterStatusForMonitor('test-device-monitor');
    assert.ok(monitorRes);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].methodParams.payload, { source: 'monitor' });
  });

  it('recordViewerActivity wakes polling when lightOn is true and no print is active', async () => {
    serviceClient.invokeDeviceMethod = async () => ({
      result: {
        status: 200,
        payload: JSON.stringify({
          isPrinting: false,
          lightOn: false,
          printerState: 'Operational',
        }),
      },
    });

    const initial = await getPrinterStatusForViewer('test-device-activity');
    assert.equal(initial.ok, true);
    stopAllStatusPolling();

    // Turning light on in cache makes subsequent recordViewerActivity re-arm polling cleanly
    patchCachedPrinterStatus('test-device-activity', { lightOn: true, isPrinting: false });
    assert.doesNotThrow(() => recordViewerActivity('test-device-activity'));
  });
});

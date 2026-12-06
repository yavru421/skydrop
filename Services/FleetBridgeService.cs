using Microsoft.JSInterop;

namespace sky_drop.Services
{
    public class DetectedDeviceInfoDto
    {
        public string DefaultName { get; set; } = "Browser Device";
        public string Platform { get; set; } = "web";
    }

    public class FleetPeerPresenceDto
    {
        public string DeviceId { get; set; } = "";
        public string Status { get; set; } = "connecting"; // connecting | connected
        public string RouteType { get; set; } = ""; // LAN DIRECT | DIRECT P2P | RELAY
    }

    public class FleetTransferProgressDto
    {
        public string PeerDeviceId { get; set; } = "";
        public string Direction { get; set; } = "sending"; // sending | receiving
        public int Percentage { get; set; }
        public double Mbps { get; set; }
        public string FileName { get; set; } = "";
        public bool IsOpfs { get; set; }
    }

    public class FleetTransferCompleteDto
    {
        public string PeerDeviceId { get; set; } = "";
        public string Direction { get; set; } = "sent"; // sent | received
        public int FileCount { get; set; }
        public long TotalBytes { get; set; }
        public int DurationMs { get; set; }
        public int ConvertedCount { get; set; }
    }

    public class FleetReceivedFileDto
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
        public long Size { get; set; }
        public string FileType { get; set; } = "";
        public bool IsOpfs { get; set; }
    }

    public class BasketItemDto
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
        public long Size { get; set; }
        public string FileType { get; set; } = "";
    }

    public class ArmedDispatchDto
    {
        public string TargetDeviceId { get; set; } = "";
        public int FileCount { get; set; }
        public long TotalBytes { get; set; }
        public string ConvertFormat { get; set; } = "original";
    }

    public class DispatchBasketResultDto
    {
        public string Mode { get; set; } = "";
        public bool Ok { get; set; }
        public bool Pushed { get; set; }
        public bool HasSubscription { get; set; }
        public string? Reason { get; set; }
    }

    public class PushStatusDto
    {
        public bool Supported { get; set; }
        public string Permission { get; set; } = "default";
        public bool Subscribed { get; set; }
        public bool IsIos { get; set; }
        public bool IsStandalone { get; set; }
    }

    public class PushToggleResultDto
    {
        public bool Ok { get; set; }
        public string? Error { get; set; }
    }

    public class FleetBridgeService : IAsyncDisposable
    {
        private readonly IJSRuntime _js;
        private DotNetObjectReference<FleetBridgeService>? _dotNetRef;
        private string? _activeDeviceId;

        public Dictionary<string, FleetPeerPresenceDto> OnlinePeers { get; } = new();

        public event Action<FleetPeerPresenceDto[]>? OnPresenceChanged;
        public event Action<QuotaSnapshotDto>? OnQuotaUpdated;
        public event Action<FleetTransferProgressDto>? OnTransferProgress;
        public event Action<FleetTransferCompleteDto>? OnTransferComplete;
        public event Action<string, FleetReceivedFileDto[]>? OnReceivedFilesChanged;
        public event Action<BasketItemDto[]>? OnBasketChanged;
        public event Action<ArmedDispatchDto[]>? OnArmedDispatchesChanged;
        public event Action<string>? OnError;

        public FleetBridgeService(IJSRuntime js)
        {
            _js = js;
        }

        public async Task<DetectedDeviceInfoDto> DetectDeviceInfoAsync()
        {
            try
            {
                var info = await _js.InvokeAsync<DetectedDeviceInfoDto>("fleetBridge.detectDeviceInfo");
                return info ?? new DetectedDeviceInfoDto();
            }
            catch
            {
                return new DetectedDeviceInfoDto();
            }
        }

        public async Task StartAsync(string myDeviceId)
        {
            if (string.IsNullOrWhiteSpace(myDeviceId)) return;
            if (_activeDeviceId == myDeviceId && _dotNetRef != null) return;

            _dotNetRef?.Dispose();
            _dotNetRef = DotNetObjectReference.Create(this);
            _activeDeviceId = myDeviceId;
            await _js.InvokeVoidAsync("fleetBridge.start", _dotNetRef, myDeviceId);
        }

        public async Task<bool> RenderQrAsync(string containerId, string text)
        {
            try
            {
                return await _js.InvokeAsync<bool>("fleetBridge.renderQr", containerId, text);
            }
            catch
            {
                return false;
            }
        }

        public async Task<bool> CopyTextAsync(string text)
        {
            try
            {
                return await _js.InvokeAsync<bool>("fleetBridge.copyText", text);
            }
            catch
            {
                return false;
            }
        }

        public async Task ScrubQueryStringAsync()
        {
            try
            {
                await _js.InvokeVoidAsync("fleetBridge.scrubQueryString");
            }
            catch { }
        }

        public async Task TriggerFilePickerAsync(string inputId)
        {
            await _js.InvokeVoidAsync("fleetBridge.triggerFilePicker", inputId);
        }

        public async Task BindPeerInputAsync(string inputId, string peerDeviceId, string convertFormat)
        {
            try
            {
                await _js.InvokeVoidAsync("fleetBridge.bindPeerInput", inputId, peerDeviceId, convertFormat);
            }
            catch { }
        }

        public async Task BindDropZoneAsync(string elementId, string peerDeviceId)
        {
            try
            {
                await _js.InvokeVoidAsync("fleetBridge.bindDropZone", elementId, peerDeviceId);
            }
            catch { }
        }

        public async Task SetDropZoneFormatAsync(string elementId, string convertFormat)
        {
            try
            {
                await _js.InvokeVoidAsync("fleetBridge.setDropZoneFormat", elementId, convertFormat);
            }
            catch { }
        }

        public async Task BindBasketInputAsync(string inputId)
        {
            try
            {
                await _js.InvokeVoidAsync("fleetBridge.bindBasketInput", inputId);
            }
            catch { }
        }

        public async Task BindBasketDropZoneAsync(string elementId)
        {
            try
            {
                await _js.InvokeVoidAsync("fleetBridge.bindBasketDropZone", elementId);
            }
            catch { }
        }

        public async Task RemoveBasketFileAsync(string fileId)
        {
            await _js.InvokeVoidAsync("fleetBridge.removeBasketFile", fileId);
        }

        public async Task ClearBasketAsync()
        {
            await _js.InvokeVoidAsync("fleetBridge.clearBasket");
        }

        public async Task<DispatchBasketResultDto> DispatchBasketToPeerAsync(string targetDeviceId, string convertFormat)
        {
            var res = await _js.InvokeAsync<DispatchBasketResultDto>("fleetBridge.dispatchBasketToPeer", targetDeviceId, convertFormat);
            return res ?? new DispatchBasketResultDto { Ok = false, Reason = "Dispatch failed." };
        }

        public async Task<DispatchBasketResultDto> RepingArmedPeerAsync(string targetDeviceId)
        {
            var res = await _js.InvokeAsync<DispatchBasketResultDto>("fleetBridge.repingArmedPeer", targetDeviceId);
            return res ?? new DispatchBasketResultDto { Ok = false, Reason = "Re-ping failed." };
        }

        public async Task<DispatchBasketResultDto> PingDeviceAsync(string targetDeviceId)
        {
            var res = await _js.InvokeAsync<DispatchBasketResultDto>("fleetBridge.pingDevice", targetDeviceId);
            return res ?? new DispatchBasketResultDto { Ok = false, Reason = "Ping failed." };
        }

        public async Task<PushToggleResultDto> TestPushSelfAsync()
        {
            var res = await _js.InvokeAsync<PushToggleResultDto>("fleetBridge.testPushSelf");
            return res ?? new PushToggleResultDto { Ok = false, Error = "Test push failed." };
        }

        public async Task<bool> CancelArmedDispatchAsync(string targetDeviceId)
        {
            return await _js.InvokeAsync<bool>("fleetBridge.cancelArmedDispatch", targetDeviceId);
        }

        public async Task<PushStatusDto> GetPushStatusAsync()
        {
            try
            {
                var status = await _js.InvokeAsync<PushStatusDto>("fleetBridge.getPushStatus");
                return status ?? new PushStatusDto();
            }
            catch
            {
                return new PushStatusDto();
            }
        }

        public async Task<PushToggleResultDto> EnablePushNotificationsAsync()
        {
            var res = await _js.InvokeAsync<PushToggleResultDto>("fleetBridge.enablePushNotifications");
            return res ?? new PushToggleResultDto { Ok = false, Error = "Failed to enable notifications." };
        }

        public async Task<PushToggleResultDto> DisablePushNotificationsAsync()
        {
            var res = await _js.InvokeAsync<PushToggleResultDto>("fleetBridge.disablePushNotifications");
            return res ?? new PushToggleResultDto { Ok = false, Error = "Failed to disable notifications." };
        }

        public async Task<bool> DownloadReceivedFileAsync(string fileId)
        {
            return await _js.InvokeAsync<bool>("fleetBridge.downloadReceivedFile", fileId);
        }

        public async Task<bool> DownloadAllZipAsync(string peerDeviceId)
        {
            return await _js.InvokeAsync<bool>("fleetBridge.downloadAllZip", peerDeviceId);
        }

        public async Task<bool> ShareReceivedFilesAsync(string peerDeviceId)
        {
            try
            {
                return await _js.InvokeAsync<bool>("fleetBridge.shareReceivedFiles", peerDeviceId);
            }
            catch
            {
                return false;
            }
        }

        public async Task StopAsync()
        {
            _activeDeviceId = null;
            OnlinePeers.Clear();
            try
            {
                await _js.InvokeVoidAsync("fleetBridge.dispose");
            }
            catch { }
            _dotNetRef?.Dispose();
            _dotNetRef = null;
        }

        public async ValueTask DisposeAsync()
        {
            await StopAsync();
        }

        [JSInvokable]
        public void TriggerFleetPresence(FleetPeerPresenceDto[] peers)
        {
            OnlinePeers.Clear();
            var list = peers ?? Array.Empty<FleetPeerPresenceDto>();
            foreach (var p in list)
            {
                if (!string.IsNullOrWhiteSpace(p.DeviceId))
                {
                    OnlinePeers[p.DeviceId] = p;
                }
            }
            OnPresenceChanged?.Invoke(list);
        }

        [JSInvokable]
        public void TriggerQuotaUpdated(QuotaSnapshotDto quota)
        {
            if (quota != null)
            {
                OnQuotaUpdated?.Invoke(quota);
            }
        }

        [JSInvokable]
        public void TriggerTransferProgress(string peerDeviceId, string direction, int percentage, double mbps, string fileName, bool isOpfs)
        {
            OnTransferProgress?.Invoke(new FleetTransferProgressDto
            {
                PeerDeviceId = peerDeviceId,
                Direction = direction,
                Percentage = percentage,
                Mbps = mbps,
                FileName = fileName,
                IsOpfs = isOpfs
            });
        }

        [JSInvokable]
        public void TriggerTransferComplete(string peerDeviceId, string direction, int fileCount, long totalBytes, int durationMs, int convertedCount)
        {
            OnTransferComplete?.Invoke(new FleetTransferCompleteDto
            {
                PeerDeviceId = peerDeviceId,
                Direction = direction,
                FileCount = fileCount,
                TotalBytes = totalBytes,
                DurationMs = durationMs,
                ConvertedCount = convertedCount
            });
        }

        [JSInvokable]
        public void TriggerReceivedFilesChanged(string peerDeviceId, FleetReceivedFileDto[] files)
        {
            OnReceivedFilesChanged?.Invoke(peerDeviceId, files ?? Array.Empty<FleetReceivedFileDto>());
        }

        [JSInvokable]
        public void TriggerBasketChanged(BasketItemDto[] items)
        {
            OnBasketChanged?.Invoke(items ?? Array.Empty<BasketItemDto>());
        }

        [JSInvokable]
        public void TriggerArmedDispatchesChanged(ArmedDispatchDto[] items)
        {
            OnArmedDispatchesChanged?.Invoke(items ?? Array.Empty<ArmedDispatchDto>());
        }

        [JSInvokable]
        public void TriggerError(string message)
        {
            OnError?.Invoke(message);
        }
    }
}

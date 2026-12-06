using Microsoft.JSInterop;

namespace sky_drop.Services
{
    public class ReceivedFileDto
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
        public long Size { get; set; }
        public string FileType { get; set; } = "";
    }

    public class FileBridgeService
    {
        private readonly IJSRuntime _jsRuntime;
        private DotNetObjectReference<FileBridgeService>? _dotNetRef;

        public event Action<string>? OnPeerIdGenerated;
        public event Action? OnConnected;
        public event Action? OnDisconnected;
        public event Action<int>? OnTransferProgress;
        public event Action<int, long, int, string>? OnTransferComplete;
        public event Action<int, long, string[]>? OnStagedFilesChanged;
        public event Action<ReceivedFileDto[]>? OnReceivedFilesChanged;
        public event Action<string>? OnError;

        public FileBridgeService(IJSRuntime jsRuntime)
        {
            _jsRuntime = jsRuntime;
        }

        public async Task InitializeAsync()
        {
            _dotNetRef?.Dispose();
            _dotNetRef = DotNetObjectReference.Create(this);
            await _jsRuntime.InvokeVoidAsync("fileBridge.initialize", _dotNetRef);
        }

        public async Task ConnectToPeerAsync(string peerId)
        {
            await _jsRuntime.InvokeVoidAsync("fileBridge.connectToPeer", peerId);
        }

        public async Task ClearStagedFilesAsync()
        {
            await _jsRuntime.InvokeVoidAsync("fileBridge.clearStagedFiles");
        }

        public async Task TriggerFilePickerAsync(string elementId)
        {
            await _jsRuntime.InvokeVoidAsync("fileBridge.triggerFilePicker", elementId);
        }

        public async Task DownloadReceivedFileAsync(string id)
        {
            await _jsRuntime.InvokeVoidAsync("fileBridge.downloadReceivedFile", id);
        }

        public async Task DownloadAllReceivedZipAsync()
        {
            await _jsRuntime.InvokeVoidAsync("fileBridge.downloadAllReceivedZip");
        }

        public async Task ShareReceivedFilesAsync()
        {
            await _jsRuntime.InvokeVoidAsync("fileBridge.shareReceivedFiles");
        }

        public async Task DisposeAsync()
        {
            try
            {
                await _jsRuntime.InvokeVoidAsync("fileBridge.dispose");
            }
            catch
            {
            }
            _dotNetRef?.Dispose();
            _dotNetRef = null;
        }

        [JSInvokable]
        public void TriggerPeerIdGenerated(string peerId) => OnPeerIdGenerated?.Invoke(peerId);

        [JSInvokable]
        public void TriggerConnected() => OnConnected?.Invoke();

        [JSInvokable]
        public void TriggerDisconnected() => OnDisconnected?.Invoke();

        [JSInvokable]
        public void TriggerTransferProgress(int percentage) => OnTransferProgress?.Invoke(percentage);

        [JSInvokable]
        public void TriggerTransferComplete(int fileCount, long totalBytes, int durationMs, string role) =>
            OnTransferComplete?.Invoke(fileCount, totalBytes, durationMs, role ?? "sender");

        [JSInvokable]
        public void TriggerStagedFilesChanged(int count, long totalBytes, string[] fileNames) =>
            OnStagedFilesChanged?.Invoke(count, totalBytes, fileNames);

        [JSInvokable]
        public void TriggerReceivedFilesChanged(ReceivedFileDto[] files) =>
            OnReceivedFilesChanged?.Invoke(files ?? Array.Empty<ReceivedFileDto>());

        [JSInvokable]
        public void TriggerError(string errorMessage) => OnError?.Invoke(errorMessage);
    }
}

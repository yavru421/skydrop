using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Components.WebAssembly.Http;

namespace sky_drop.Services
{
    public class AuthUserDto
    {
        public string Id { get; set; } = "";
        public string Email { get; set; } = "";
        public string DisplayName { get; set; } = "";
        public string Tier { get; set; } = "free";
        public bool EmailVerified { get; set; }
        public string CreatedAt { get; set; } = "";
    }

    public class DeviceDto
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
        public string Platform { get; set; } = "web";
        public string CreatedAt { get; set; } = "";
        public string LastSeenAt { get; set; } = "";
        public bool HasPush { get; set; }
    }

    public class QuotaSnapshotDto
    {
        public string Tier { get; set; } = "free";
        public bool IsUnlimited { get; set; }
        public string Month { get; set; } = "";
        public long BytesUsed { get; set; }
        public int Transfers { get; set; }
        public long LimitBytes { get; set; } = 3221225472;
        public long RemainingBytes { get; set; } = 3221225472;
        public string ResetsAt { get; set; } = "";
        public string CheckoutUrl { get; set; } = "";
    }

    public class AuthSessionResponseDto
    {
        public bool Authenticated { get; set; }
        public AuthUserDto? User { get; set; }
        public DeviceDto? CurrentDevice { get; set; }
        public List<DeviceDto>? Devices { get; set; }
        public string? CheckoutUrl { get; set; }
        public string? AnnualCheckoutUrl { get; set; }
        public string? Error { get; set; }
    }

    public class QrLoginCreateResponseDto
    {
        public bool Ok { get; set; }
        public string Code { get; set; } = "";
        public string ExpiresAt { get; set; } = "";
        public string? Error { get; set; }
    }

    public class DeviceMutationResponseDto
    {
        public bool Ok { get; set; }
        public List<DeviceDto>? Devices { get; set; }
        public string? Error { get; set; }
    }

    public class LicenseVerifyResponseDto
    {
        public bool Ok { get; set; }
        public string Tier { get; set; } = "";
        public string? Error { get; set; }
    }

    public class AuthActionResult
    {
        public bool Success { get; set; }
        public string? Error { get; set; }
    }

    public class AuthService
    {
        private static readonly JsonSerializerOptions JsonOpts = new()
        {
            PropertyNameCaseInsensitive = true
        };

        private readonly HttpClient _http;

        public bool IsInitialized { get; private set; }
        public AuthUserDto? CurrentUser { get; private set; }
        public DeviceDto? CurrentDevice { get; private set; }
        public List<DeviceDto> Devices { get; private set; } = new();
        public QuotaSnapshotDto? Quota { get; private set; }
        public string CheckoutUrl { get; private set; } = "https://snaptempo.gumroad.com/l/loftlink-unlimited";
        public string AnnualCheckoutUrl { get; private set; } = "https://snaptempo.gumroad.com/l/loftlink-annual";

        public bool IsAuthenticated => CurrentUser != null && CurrentDevice != null;
        public bool IsFounder => CurrentUser != null && CurrentUser.Tier == "founder";
        public bool IsUnlimited => CurrentUser != null && (CurrentUser.Tier == "unlimited" || CurrentUser.Tier == "pro" || CurrentUser.Tier == "founder");

        public event Action? OnAuthStateChanged;

        public AuthService(HttpClient http)
        {
            _http = http;
        }

        private async Task<HttpResponseMessage> SendSameOriginAsync(HttpMethod method, string url, object? payload = null)
        {
            using var req = new HttpRequestMessage(method, url);
            req.SetBrowserRequestCredentials(BrowserRequestCredentials.SameOrigin);
            if (payload != null)
            {
                req.Content = JsonContent.Create(payload);
            }
            return await _http.SendAsync(req);
        }

        private void ApplySession(AuthSessionResponseDto? dto)
        {
            if (dto == null)
            {
                ClearLocalState();
                return;
            }

            if (!string.IsNullOrWhiteSpace(dto.CheckoutUrl))
            {
                CheckoutUrl = dto.CheckoutUrl;
            }
            if (!string.IsNullOrWhiteSpace(dto.AnnualCheckoutUrl))
            {
                AnnualCheckoutUrl = dto.AnnualCheckoutUrl;
            }

            if (dto.Authenticated && dto.User != null)
            {
                CurrentUser = dto.User;
                CurrentDevice = dto.CurrentDevice;
                Devices = dto.Devices ?? new List<DeviceDto>();
            }
            else
            {
                ClearLocalState();
            }
        }

        private void ClearLocalState()
        {
            CurrentUser = null;
            CurrentDevice = null;
            Devices = new List<DeviceDto>();
            Quota = null;
        }

        public void UpdateQuotaLocal(QuotaSnapshotDto quota)
        {
            Quota = quota;
            if (!string.IsNullOrWhiteSpace(quota.CheckoutUrl))
            {
                CheckoutUrl = quota.CheckoutUrl;
            }
            if (CurrentUser != null && !string.IsNullOrWhiteSpace(quota.Tier))
            {
                CurrentUser.Tier = quota.Tier;
            }
            OnAuthStateChanged?.Invoke();
        }

        public async Task<bool> RefreshSessionAsync(bool includeQuota = true)
        {
            try
            {
                using var res = await SendSameOriginAsync(HttpMethod.Get, "/api/auth/me");
                var dto = await res.Content.ReadFromJsonAsync<AuthSessionResponseDto>(JsonOpts);
                ApplySession(dto);
                IsInitialized = true;

                if (IsAuthenticated && includeQuota)
                {
                    await RefreshQuotaInternalAsync();
                }

                OnAuthStateChanged?.Invoke();
                return IsAuthenticated;
            }
            catch
            {
                IsInitialized = true;
                OnAuthStateChanged?.Invoke();
                return false;
            }
        }

        public async Task RefreshQuotaAsync()
        {
            await RefreshQuotaInternalAsync();
            OnAuthStateChanged?.Invoke();
        }

        private async Task RefreshQuotaInternalAsync()
        {
            if (!IsAuthenticated) return;
            try
            {
                using var res = await SendSameOriginAsync(HttpMethod.Get, "/api/fleet/quota");
                if (res.IsSuccessStatusCode)
                {
                    var snap = await res.Content.ReadFromJsonAsync<QuotaSnapshotDto>(JsonOpts);
                    if (snap != null)
                    {
                        Quota = snap;
                        if (!string.IsNullOrWhiteSpace(snap.CheckoutUrl))
                        {
                            CheckoutUrl = snap.CheckoutUrl;
                        }
                    }
                }
            }
            catch
            {
                // Keep previous snapshot on transient failure
            }
        }

        public async Task<AuthActionResult> RegisterAsync(string email, string password, string? deviceName, string? platform)
        {
            try
            {
                using var res = await SendSameOriginAsync(HttpMethod.Post, "/api/auth/register", new
                {
                    email = email.Trim(),
                    password,
                    deviceName,
                    platform
                });
                var dto = await res.Content.ReadFromJsonAsync<AuthSessionResponseDto>(JsonOpts);
                if (!res.IsSuccessStatusCode || dto == null || !dto.Authenticated)
                {
                    return new AuthActionResult { Success = false, Error = dto?.Error ?? $"Registration failed ({(int)res.StatusCode})." };
                }

                ApplySession(dto);
                IsInitialized = true;
                await RefreshQuotaInternalAsync();
                OnAuthStateChanged?.Invoke();
                return new AuthActionResult { Success = true };
            }
            catch (Exception ex)
            {
                return new AuthActionResult { Success = false, Error = $"Network error: {ex.Message}" };
            }
        }

        public async Task<AuthActionResult> LoginAsync(string email, string password, string? deviceName, string? platform)
        {
            try
            {
                using var res = await SendSameOriginAsync(HttpMethod.Post, "/api/auth/login", new
                {
                    email = email.Trim(),
                    password,
                    deviceName,
                    platform
                });
                var dto = await res.Content.ReadFromJsonAsync<AuthSessionResponseDto>(JsonOpts);
                if (!res.IsSuccessStatusCode || dto == null || !dto.Authenticated)
                {
                    return new AuthActionResult { Success = false, Error = dto?.Error ?? $"Sign in failed ({(int)res.StatusCode})." };
                }

                ApplySession(dto);
                IsInitialized = true;
                await RefreshQuotaInternalAsync();
                OnAuthStateChanged?.Invoke();
                return new AuthActionResult { Success = true };
            }
            catch (Exception ex)
            {
                return new AuthActionResult { Success = false, Error = $"Network error: {ex.Message}" };
            }
        }

        public async Task LogoutAsync()
        {
            try
            {
                using var _ = await SendSameOriginAsync(HttpMethod.Post, "/api/auth/logout");
            }
            catch
            {
            }
            ClearLocalState();
            OnAuthStateChanged?.Invoke();
        }

        public async Task<AuthActionResult> RenameDeviceAsync(string deviceId, string newName)
        {
            try
            {
                using var res = await SendSameOriginAsync(HttpMethod.Post, "/api/auth/devices/rename", new
                {
                    deviceId,
                    name = newName.Trim()
                });
                var dto = await res.Content.ReadFromJsonAsync<DeviceMutationResponseDto>(JsonOpts);
                if (!res.IsSuccessStatusCode || dto == null || !dto.Ok)
                {
                    return new AuthActionResult { Success = false, Error = dto?.Error ?? "Rename failed." };
                }

                if (dto.Devices != null)
                {
                    Devices = dto.Devices;
                    if (CurrentDevice != null)
                    {
                        CurrentDevice = Devices.FirstOrDefault(d => d.Id == CurrentDevice.Id) ?? CurrentDevice;
                    }
                }
                OnAuthStateChanged?.Invoke();
                return new AuthActionResult { Success = true };
            }
            catch (Exception ex)
            {
                return new AuthActionResult { Success = false, Error = ex.Message };
            }
        }

        public async Task<AuthActionResult> RevokeDeviceAsync(string deviceId)
        {
            try
            {
                using var res = await SendSameOriginAsync(HttpMethod.Delete, $"/api/auth/devices/{Uri.EscapeDataString(deviceId)}");
                var dto = await res.Content.ReadFromJsonAsync<DeviceMutationResponseDto>(JsonOpts);
                if (!res.IsSuccessStatusCode || dto == null || !dto.Ok)
                {
                    return new AuthActionResult { Success = false, Error = dto?.Error ?? "Remove device failed." };
                }

                if (CurrentDevice != null && CurrentDevice.Id == deviceId)
                {
                    ClearLocalState();
                }
                else if (dto.Devices != null)
                {
                    Devices = dto.Devices;
                }
                OnAuthStateChanged?.Invoke();
                return new AuthActionResult { Success = true };
            }
            catch (Exception ex)
            {
                return new AuthActionResult { Success = false, Error = ex.Message };
            }
        }

        public async Task<QrLoginCreateResponseDto> CreateQrLoginAsync()
        {
            try
            {
                using var res = await SendSameOriginAsync(HttpMethod.Post, "/api/auth/qr-login/create");
                var dto = await res.Content.ReadFromJsonAsync<QrLoginCreateResponseDto>(JsonOpts);
                if (!res.IsSuccessStatusCode || dto == null || !dto.Ok)
                {
                    return new QrLoginCreateResponseDto { Ok = false, Error = dto?.Error ?? "Could not create QR link." };
                }
                return dto;
            }
            catch (Exception ex)
            {
                return new QrLoginCreateResponseDto { Ok = false, Error = ex.Message };
            }
        }

        public async Task<AuthActionResult> ClaimQrLoginAsync(string code, string? deviceName, string? platform)
        {
            try
            {
                using var res = await SendSameOriginAsync(HttpMethod.Post, "/api/auth/qr-login/claim", new
                {
                    code = code.Trim(),
                    deviceName,
                    platform
                });
                var dto = await res.Content.ReadFromJsonAsync<AuthSessionResponseDto>(JsonOpts);
                if (!res.IsSuccessStatusCode || dto == null || !dto.Authenticated)
                {
                    return new AuthActionResult { Success = false, Error = dto?.Error ?? "QR code expired or already used." };
                }

                ApplySession(dto);
                IsInitialized = true;
                await RefreshQuotaInternalAsync();
                OnAuthStateChanged?.Invoke();
                return new AuthActionResult { Success = true };
            }
            catch (Exception ex)
            {
                return new AuthActionResult { Success = false, Error = ex.Message };
            }
        }

        public async Task<AuthActionResult> RedeemLicenseKeyAsync(string licenseKey)
        {
            try
            {
                using var res = await SendSameOriginAsync(HttpMethod.Post, "/api/auth/license", new
                {
                    licenseKey = licenseKey.Trim()
                });
                var dto = await res.Content.ReadFromJsonAsync<LicenseVerifyResponseDto>(JsonOpts);
                if (!res.IsSuccessStatusCode || dto == null || !dto.Ok)
                {
                    return new AuthActionResult { Success = false, Error = dto?.Error ?? "License verification failed." };
                }

                if (CurrentUser != null && !string.IsNullOrWhiteSpace(dto.Tier))
                {
                    CurrentUser.Tier = dto.Tier;
                }
                await RefreshQuotaInternalAsync();
                OnAuthStateChanged?.Invoke();
                return new AuthActionResult { Success = true };
            }
            catch (Exception ex)
            {
                return new AuthActionResult { Success = false, Error = ex.Message };
            }
        }

        public async Task<AuthActionResult> ChangePasswordAsync(string currentPassword, string newPassword)
        {
            try
            {
                using var res = await SendSameOriginAsync(HttpMethod.Post, "/api/auth/change-password", new
                {
                    currentPassword,
                    newPassword
                });
                var dto = await res.Content.ReadFromJsonAsync<DeviceMutationResponseDto>(JsonOpts);
                if (!res.IsSuccessStatusCode || dto == null || !dto.Ok)
                {
                    return new AuthActionResult { Success = false, Error = dto?.Error ?? "Could not update password." };
                }
                return new AuthActionResult { Success = true };
            }
            catch (Exception ex)
            {
                return new AuthActionResult { Success = false, Error = ex.Message };
            }
        }

        public async Task<AuthActionResult> DeleteAccountAsync(string password)
        {
            try
            {
                using var res = await SendSameOriginAsync(HttpMethod.Post, "/api/auth/delete-account", new
                {
                    password
                });
                var dto = await res.Content.ReadFromJsonAsync<DeviceMutationResponseDto>(JsonOpts);
                if (!res.IsSuccessStatusCode || dto == null || !dto.Ok)
                {
                    return new AuthActionResult { Success = false, Error = dto?.Error ?? "Could not delete account." };
                }
                ClearLocalState();
                OnAuthStateChanged?.Invoke();
                return new AuthActionResult { Success = true };
            }
            catch (Exception ex)
            {
                return new AuthActionResult { Success = false, Error = ex.Message };
            }
        }
    }
}

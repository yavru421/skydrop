using Microsoft.AspNetCore.Components.Web;
using Microsoft.AspNetCore.Components.WebAssembly.Hosting;
using skydrop;

var builder = WebAssemblyHostBuilder.CreateDefault(args);
builder.RootComponents.Add<App>("#app");
builder.RootComponents.Add<HeadOutlet>("head::after");

builder.Services.AddScoped(sp => new HttpClient { BaseAddress = new Uri(builder.HostEnvironment.BaseAddress) });
builder.Services.AddScoped<sky_drop.Services.FileBridgeService>();
builder.Services.AddScoped<sky_drop.Services.AuthService>();
builder.Services.AddScoped<sky_drop.Services.FleetBridgeService>();

await builder.Build().RunAsync();

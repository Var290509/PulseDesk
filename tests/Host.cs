using System;
using System.IO;
using System.Drawing;
using System.Net;
using System.Reflection;
using System.Windows.Forms;
using System.Threading.Tasks;
using PulseDesk;

// Load the shipped EXE with an isolated profile and no LAN listener or discovery.
class TestHost {
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern IntPtr WindowFromPoint(Point p);
    [STAThread]
    static void Main(string[] args) {
        try {
            typeof(NetworkCore).Assembly.GetType("PulseDesk.Program")
                .GetMethod("PrepareEmbeddedRuntime", BindingFlags.NonPublic | BindingFlags.Static).Invoke(null, null);
            Run(args);
        } catch (Exception ex) { Console.Error.WriteLine(ex); Environment.ExitCode = 1; }
    }
    static void Run(string[] args) {
        NativeWin32.SetProcessDPIAware();
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        string profile = Path.Combine(Path.GetFullPath("tests/work"), "PulseTest-" + Guid.NewGuid().ToString("N"));
        Environment.SetEnvironmentVariable("WEBVIEW2_USER_DATA_FOLDER", Path.Combine(profile, "web"));
        var core = (NetworkCore)Activator.CreateInstance(typeof(NetworkCore),
            BindingFlags.Instance | BindingFlags.NonPublic, null, new object[]{profile,IPAddress.Loopback}, null);
        bool receiveId = args[0] == "id-host";
        bool dialId = args[0] == "id-phone";
        string target = receiveId || dialId ? args[1] : "";
        if (target != "" && !System.Text.RegularExpressions.Regex.IsMatch(target, @"^[1-9]\d{8}$"))
            throw new ArgumentException("Invalid test Desk ID");
        core.Config.hostPort = 0;
        core.Config.alias = "Test desktop";
        core.Config.askAccept = false;
        core.Config.allowFiles = false;
        core.Config.unattended = args[0] == "touch";
        core.Config.allowInput = args[0] == "touch" || receiveId;
        core.Config.onlineAccess = receiveId || dialId || args[0]=="native";
        if (args[0] == "relay") core.Config.relays.Add(args[1]);
        core.Start();
        var form = new Form();
        form.StartPosition = FormStartPosition.Manual;
        var bounds = Screen.PrimaryScreen.Bounds;
        form.FormBorderStyle = FormBorderStyle.None;
        form.Bounds = new Rectangle(bounds.Width/2-260,bounds.Height/2-135,520,270);
        form.BackColor = Color.FromArgb(20,35,64);
        var box = new TextBox {Multiline=true, Text="", Bounds=new Rectangle(40,85,440,100),Font=new Font("Segoe UI",18)};
        var label = new Label {Text="PulseDesk   /   Local input test", ForeColor=Color.White, Bounds=new Rectangle(40,20,450,54),Font=new Font("Segoe UI",16)};
        form.Controls.Add(label);
        form.Controls.Add(box);
        box.MouseDown += (s,e) => { Console.WriteLine("CLICK"); label.Text="Tap received"; form.BackColor=Color.DarkGreen; };
        box.TextChanged += (s,e) => { if (box.Text == "Pulse42") Console.WriteLine("TYPED"); };
        form.TopMost = args[0] == "touch";
        if(receiveId) {
            form.Bounds=bounds;
            form.TopMost=true;
            box.Location=new Point(bounds.Width/2-220,bounds.Height/2-50);
            label.Location=new Point(bounds.Width/2-220,bounds.Height/2-125);
        }
        bool native = receiveId || dialId || args[0] == "native" || args[0] == "phone";
        Form active = native ? new MainForm(core) : form;
        core.UiEmitter = native ? core.UiEmitter : new Action<string,object>((type,data) => {
            if(type == "clients_changed" && ((System.Collections.IList)data).Count > 0) Console.WriteLine("CLIENT");
        });
        if(receiveId) {
            var original = core.UiEmitter;
            core.UiEmitter = (type,data) => {
                original(type,data);
                if(type=="incoming_request" && (string)data.GetType().GetProperty("fromId").GetValue(data)==target
                    && (string)data.GetType().GetProperty("route").GetValue(data)=="Internet ID") {
                    active.BeginInvoke(new Action(async delegate() {
                        await Task.Delay(750);
                        dynamic engine=((dynamic)active.Controls[0]).CoreWebView2;
                        string answer=await engine.ExecuteScriptAsync(@"(()=>{
                          const ok=modalIncoming.classList.contains('active') && incCallerMeta.textContent.includes('Internet ID')
                            && incCallerMeta.textContent.replace(/\D/g,'').startsWith('"+target+@"');
                          if(ok)btnIncAccept.click();
                          return ok;
                        })()");
                        if(answer=="true") { form.Show(); form.Activate(); box.Focus(); Console.WriteLine("ACCEPTED"); }
                    }));
                }
                if(type=="clients_changed" && ((System.Collections.IList)data).Count>0) Console.WriteLine("CLIENT");
            };
        }
        active.Shown += (sender,e) => {
            Console.WriteLine("READY " + core.ActivePort + " " + core.Config.id + " " + core.Config.token + " " + core.Config.pin);
            if (native) TestUI(active, core, args[0] == "phone" || dialId, target);
            Task.Run(delegate {
                string command;
                while ((command = Console.ReadLine()) != null) {
                    if(command=="stop") break;
                    if(command=="focus") active.BeginInvoke(new Action(delegate {
                        if (WindowFromPoint(new Point(bounds.Width/2,bounds.Height/2)) == box.Handle)
                            Console.WriteLine("TARGET");
                        if (form.ContainsFocus && box.Focused) Console.WriteLine("FOCUS");
                    }));
                }
                active.BeginInvoke(new Action(active.Close));
            });
        };
        var timer = new Timer {Interval=65000};
        timer.Tick += (s,e)=>active.Close();
        timer.Start();
        Application.Run(active);
        core.Stop();
    }
    static async void TestUI(Form form,NetworkCore core,bool phone,string target) {
        dynamic web = form.Controls[0];
        for(int n=0;n<55;n++){
            await Task.Delay(250);
            if(web.CoreWebView2==null) continue;
            string result=await web.CoreWebView2.ExecuteScriptAsync("document.getElementById('myDeskId')?.textContent.replaceAll(' ','')");
            if(result != "\""+core.Config.id+"\"") continue;
            Console.WriteLine("BRIDGE");
            if(target!="") {
                for(int i=0;i<60;i++){
                    string idState=await web.CoreWebView2.ExecuteScriptAsync("globalStatusText.textContent");
                    if(idState.Contains("ID online")) { Console.WriteLine("ONLINE"); break; }
                    await Task.Delay(250);
                }
                if(!phone)return;
            }
            if(phone) {
                var engine = web.CoreWebView2;
                await engine.ExecuteScriptAsync("remoteTargetInput.value='"+(target!="" ? target : "127.0.0.1:48621")+"';btnConnect.click()");
                string last="";
                for(int i=0;i<130;i++){
                    await Task.Delay(250);
                    string state=await engine.ExecuteScriptAsync("sessionOverlay.classList.contains('active') ? overlayTitle.textContent : remoteCanvas.width");
                    if(state!=last) { Console.WriteLine("STATE "+state); last=state; }
                    if(state.Contains("Unable")) {
                        Console.WriteLine((string)await engine.ExecuteScriptAsync("overlaySub.textContent"));
                        return;
                    }
                    if (state.Contains("Waiting")) { Console.WriteLine("PENDING"); continue; }
                    if (state!="454") continue;
                    if(target!="") {
                        string route=await engine.ExecuteScriptAsync("sbRouteLabel.textContent");
                        if(!route.Contains("Internet ID"))throw new Exception("Unexpected route: "+route);
                        Console.WriteLine("WEBRTC");
                    }
                    await Task.Delay(700);
                    await engine.ExecuteScriptAsync(@"(()=>{
                      const r=remoteCanvas.getBoundingClientRect();
                      for (const name of ['mousedown','mouseup']) remoteCanvas.dispatchEvent(new MouseEvent(name,
                        {bubbles:true,clientX:r.left+r.width*.3,clientY:r.top+r.height*.219,button:0}));
                    })()");
                    await Task.Delay(1100);
                    await engine.ExecuteScriptAsync("sbKeysBtn.click();sendTextInput.value='Windows to Android';btnSendText.click();drawerCloseBtn.click()");
                    Console.WriteLine("INPUT_SENT");
                    return;
                }
                return;
            }
            using (var f=File.Create("tests/native.png"))
                await web.CoreWebView2.CapturePreviewAsync(Microsoft.Web.WebView2.Core.CoreWebView2CapturePreviewImageFormat.Png, f);
            return;
        }
        Console.WriteLine("BRIDGE_FAILED");
    }
}

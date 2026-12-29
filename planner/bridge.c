#include <glib-unix.h>
#include <glib/gstdio.h>
// GTK signal, SQLite parameter and desktop bindings for Blood.
#include <gtk/gtk.h>
#include <gtk-layer-shell.h>
#include <sqlite3.h>
#include <sys/stat.h>
#include <unistd.h>
#include <signal.h>
#include <stdlib.h>
#include <fcntl.h>
#include <sys/file.h>
#include <X11/Xlib.h>
#include <X11/extensions/scrnsaver.h>
#include <linux/input.h>
#include <sys/ioctl.h>
#include <sys/eventfd.h>
#include <poll.h>
#include <errno.h>
#include <math.h>
#include <time.h>
static sqlite3 *db;
static GtkWidget *w[256];
static GQueue events=G_QUEUE_INIT;
static gboolean loading=TRUE;
static gint64 epoch,last_input=-1000000;
static gboolean dragging;
static int held,guardfd=-1;
static GPid child;
static Display *xdisplay;
static XScreenSaverInfo *xinfo;
static void enqueue(int n){if(!loading)g_queue_push_tail(&events,GINT_TO_POINTER(n));}
static void clicked(GtkWidget *widget,gpointer n){if(GPOINTER_TO_INT(n)==14&&dragging){dragging=FALSE;return;}enqueue(GPOINTER_TO_INT(n));}
static gboolean close_window(GtkWidget *win,GdkEvent *e,gpointer data){enqueue(9);return TRUE;}
static gboolean grabbed,moving,pet_hidden;
static double grab_x,grab_y;
static int grab_right,grab_bottom;
static int right_gap=26,bottom_gap=26;
static volatile gint gaze_x,gaze_y;
static volatile gint cat_cx=0,cat_cy=0,cat_hw=0,cat_hh=0;
static volatile gint gaze_stop;
static gboolean pet_positioned;
static void start_gaze(void);
static GdkMonitor *last_monitor;
static double drag_shift_x,drag_shift_y,drag_acc_x,drag_acc_y;
static volatile gint64 key_bits;
static volatile gint64 last_key_time=-1000000;
static guint hold_source;
static GtkWidget *pet_toggle_item;
static gboolean begin_pet(gpointer unused){
 hold_source=0;
 if(grabbed&&!moving){held=1;enqueue(7);}
 return G_SOURCE_REMOVE;
}
static void end_hold(void){
 if(hold_source){g_source_remove(hold_source);hold_source=0;}
 held=0;
}
static void position_pet(int right,int bottom){
 if(!w[11])return;
 GtkWindow *pet=GTK_WINDOW(w[11]);
 GdkDisplay *display=gtk_widget_get_display(w[11]);
 if(!display)return;
 GdkMonitor *monitor=NULL;
 // On X11, follow the monitor under the pointer while dragging. Wayland has no global pointer position.
 if(grabbed&&!gtk_layer_is_supported()){
  GdkSeat *seat=gdk_display_get_default_seat(display);
  GdkDevice *pointer=seat?gdk_seat_get_pointer(seat):NULL;
  gint px=0,py=0;
  if(pointer){
   gdk_device_get_position(pointer,NULL,&px,&py);
   monitor=gdk_display_get_monitor_at_point(display,px,py);
  }
 }
 if(!monitor&&gtk_widget_get_realized(w[11]))
  monitor=gdk_display_get_monitor_at_window(display,gtk_widget_get_window(w[11]));
 if(!monitor)monitor=gdk_display_get_monitor(display,0);
 if(!monitor)return;
 GdkRectangle area,geo;
 gdk_monitor_get_workarea(monitor,&area);
 gdk_monitor_get_geometry(monitor,&geo);
 int width=MAX(1,gtk_widget_get_allocated_width(w[11]));
 int height=MAX(1,gtk_widget_get_allocated_height(w[11]));
 int nr=CLAMP(right,0,MAX(0,area.width-width));
 int nb=CLAMP(bottom,0,MAX(0,area.height-height-40));
 // Cache the cat window center and workarea scale for cursor gaze.
 g_atomic_int_set(&cat_cx,area.x+area.width-nr-width/2);
 g_atomic_int_set(&cat_cy,area.y+area.height-nb-height/2);
 g_atomic_int_set(&cat_hw,MAX(1,area.width/2));
 g_atomic_int_set(&cat_hh,MAX(1,area.height/2));
 if(pet_positioned&&nr==right_gap&&nb==bottom_gap&&monitor==last_monitor)return;
 right_gap=nr;bottom_gap=nb;last_monitor=monitor;pet_positioned=TRUE;
 if(gtk_layer_is_supported()){
  // layer-shell margins are measured from the output edge, not the workarea edge.
  int off_r=MAX(0,(geo.x+geo.width)-(area.x+area.width));
  int off_b=MAX(0,(geo.y+geo.height)-(area.y+area.height));
  gtk_layer_set_margin(pet,GTK_LAYER_SHELL_EDGE_RIGHT,off_r+right_gap);
  gtk_layer_set_margin(pet,GTK_LAYER_SHELL_EDGE_BOTTOM,off_b+bottom_gap);
 }else gtk_window_move(pet,area.x+area.width-width-right_gap,area.y+area.height-height-bottom_gap);
}
static gboolean pet_motion(GtkWidget *a,GdkEventMotion *e,gpointer data){
 if(!grabbed||!(e->state&GDK_BUTTON1_MASK))return FALSE;
 if(gtk_layer_is_supported()){
  // Wayland reports surface-relative coordinates. Compensate for the shift applied
  // to the surface so each event yields the pointer's real movement, and accumulate
  // until the drag threshold is crossed.
  double dx=(e->x-grab_x)+drag_shift_x;
  double dy=(e->y-grab_y)+drag_shift_y;
  drag_shift_x=0;drag_shift_y=0;
  grab_x=e->x;grab_y=e->y;
  if(!moving){
   drag_acc_x+=dx;drag_acc_y+=dy;
   if(fabs(drag_acc_x)+fabs(drag_acc_y)<6)return TRUE;
   dx=drag_acc_x;dy=drag_acc_y;
   moving=TRUE;end_hold();
  }
  int oldr=right_gap,oldb=bottom_gap;
  position_pet((int)lround(right_gap-dx),(int)lround(bottom_gap-dy));
  drag_shift_x=oldr-right_gap;drag_shift_y=oldb-bottom_gap;
 }else{
  // X11 root coordinates stay stable while the window moves under the pointer.
  int dx=(int)(e->x_root-grab_x);int dy=(int)(e->y_root-grab_y);
  if(!moving&&ABS(dx)+ABS(dy)<6)return TRUE;
  moving=TRUE;end_hold();
  position_pet(grab_right-dx,grab_bottom-dy);
 }
 return TRUE;
}
static gboolean press(GtkWidget *a,GdkEventButton *e,gpointer data){
 if(e->button==3&&e->type==GDK_BUTTON_PRESS)enqueue(8);
 if(e->button!=1)return TRUE;
 if(e->type==GDK_BUTTON_PRESS){
  end_hold();grabbed=TRUE;moving=FALSE;
  if(gtk_layer_is_supported()){
   grab_x=e->x;grab_y=e->y;drag_shift_x=0;drag_shift_y=0;drag_acc_x=0;drag_acc_y=0;
  }else{
   grab_x=e->x_root;grab_y=e->y_root;grab_right=right_gap;grab_bottom=bottom_gap;
  }
  hold_source=g_timeout_add(340,begin_pet,NULL);
 }else if(e->type==GDK_BUTTON_RELEASE&&grabbed){
  if(moving)enqueue(92);
  else if(!held)enqueue(8);
  grabbed=FALSE;moving=FALSE;end_hold();
 }
 return TRUE;
}
void hp_position(int x,int y){position_pet(x,y);}
int hp_gap(int vertical){return vertical?bottom_gap:right_gap;}
int hp_resume_seconds(void){
 const char *raw=g_getenv("HEMOPAWS_RESUME_SECONDS");
 if(!raw||!*raw)return 0;
 char *end=NULL;
 long long value=g_ascii_strtoll(raw,&end,10);
 if(end==raw)return 0;
 while(*end&&g_ascii_isspace(*end))end++;
 if(*end||value<1||value>10800)return 0;
 return (int)value;
}
void hp_pet_visible(int show){
 if(!show){
  // Cancel any in-flight drag/hold so hiding from the tray cannot leave stale state.
  end_hold();grabbed=FALSE;moving=FALSE;
 }
 pet_hidden=!show;
 if(w[11]){
  gtk_widget_set_visible(w[11],show);
  if(!show&&gtk_widget_get_realized(w[11]))gtk_widget_input_shape_combine_region(w[11],NULL);
 }
 if(pet_toggle_item)gtk_menu_item_set_label(GTK_MENU_ITEM(pet_toggle_item),pet_hidden?"Show cat":"Hide cat");
}
static void toggle_pet(GtkMenuItem *item,gpointer data){
 hp_pet_visible(pet_hidden);
}
void hp_copy_folder(void){
 char *path=g_canonicalize_filename("browser-extension",NULL);
 GtkClipboard *clip=gtk_clipboard_get(GDK_SELECTION_CLIPBOARD);
 gtk_clipboard_set_text(clip,path,-1);g_free(path);
}
int hp_studio(int mode){
 const char *view=mode==1?"photo":(mode==2?"shaders":(mode==3?"sample":"blank"));
 char *script=g_canonicalize_filename("studio/serve.py",NULL);
 gboolean ready=access(script,R_OK)==0&&access("studio/bleed/app.html",R_OK)==0&&access("studio/bleed/editor.wasm",R_OK)==0;
 if(!ready){g_free(script);return -1;}
 gchar *argv[]={"python3",script,"--open",(gchar*)view,NULL};
 gboolean ok=g_spawn_async(NULL,argv,NULL,G_SPAWN_SEARCH_PATH,NULL,NULL,NULL,NULL);
 g_free(script);
 return ok?0:-1;
}
static double drag_y;

static gboolean drag_start(GtkWidget *widget,GdkEventButton *e,gpointer data){
 if(e->button==1){dragging=FALSE;drag_y=e->y_root;}
 return FALSE;
}
static gboolean drag_move(GtkWidget *widget,GdkEventMotion *e,gpointer data){
 if(!(e->state&GDK_BUTTON1_MASK))return FALSE;
 while(ABS(e->y_root-drag_y)>=12){
  int direction=e->y_root<drag_y?-1:1;
  drag_y+=12*direction;dragging=TRUE;enqueue(direction<0?5:6);
 }
 return FALSE;
}
static gboolean scroll(GtkWidget *a,GdkEventScroll *e,gpointer data){
 if(e->direction==GDK_SCROLL_UP)enqueue(5);
 if(e->direction==GDK_SCROLL_DOWN)enqueue(6);
 return TRUE;
}
static int key_bit_of_val(guint kv){
 switch(kv){
  case GDK_KEY_q:return 0;case GDK_KEY_w:return 1;case GDK_KEY_e:return 2;case GDK_KEY_r:return 3;case GDK_KEY_t:return 4;
  case GDK_KEY_y:return 5;case GDK_KEY_u:return 6;case GDK_KEY_i:return 7;case GDK_KEY_o:return 8;case GDK_KEY_p:return 9;
  case GDK_KEY_a:return 10;case GDK_KEY_s:return 11;case GDK_KEY_d:return 12;case GDK_KEY_f:return 13;case GDK_KEY_g:return 14;
  case GDK_KEY_h:return 15;case GDK_KEY_j:return 16;case GDK_KEY_k:return 17;case GDK_KEY_l:return 18;case GDK_KEY_semicolon:return 19;
  case GDK_KEY_z:return 20;case GDK_KEY_x:return 21;case GDK_KEY_c:return 22;case GDK_KEY_v:return 23;case GDK_KEY_b:return 24;
  case GDK_KEY_n:return 25;case GDK_KEY_m:return 26;case GDK_KEY_comma:return 27;case GDK_KEY_period:return 28;case GDK_KEY_space:return 29;
  case GDK_KEY_1:return 30;case GDK_KEY_2:return 31;case GDK_KEY_3:return 32;case GDK_KEY_4:return 33;case GDK_KEY_5:return 34;
  case GDK_KEY_6:return 35;case GDK_KEY_7:return 36;case GDK_KEY_8:return 37;case GDK_KEY_9:return 38;case GDK_KEY_0:return 39;
  case GDK_KEY_slash:return 40;
  default:return -1;
 }
}
// In-app only: GTK key events from HemoPaws' own text fields. No global/raw-input access.
static gboolean key(GtkWidget *widget,GdkEventKey *e,gpointer data){
 if(!w[10]||gtk_widget_get_toplevel(widget)!=w[10])return FALSE;
 int bit=key_bit_of_val(gdk_keyval_to_lower(e->keyval));
 if(bit>=0){
  if(e->type==GDK_KEY_PRESS){
   __atomic_fetch_or(&key_bits,((gint64)1<<bit),__ATOMIC_RELAXED);
   last_key_time=g_get_monotonic_time();last_input=last_key_time;
  }else if(e->type==GDK_KEY_RELEASE){
   __atomic_fetch_and(&key_bits,~((gint64)1<<bit),__ATOMIC_RELAXED);
  }
 }
 return FALSE;
}
static gboolean focus_out(GtkWidget *widget,GdkEventFocus *e,gpointer data){
 if(w[10]&&gtk_widget_get_toplevel(widget)==w[10])__atomic_store_n(&key_bits,0,__ATOMIC_RELAXED);
 return FALSE;
}
static void clear_in_app_keys(void){__atomic_store_n(&key_bits,0,__ATOMIC_RELAXED);}
static gboolean activity(gint fd,GIOCondition c,gpointer data){
 char buf[256];
 if(read(fd,buf,sizeof buf)>0){last_input=g_get_monotonic_time();return TRUE;}
 close(fd);return FALSE;
}
#include <libayatana-appindicator/app-indicator.h>
static AppIndicator *tray;
static GtkWidget *status_line;
static GPid spotube_pid;
static GtkWidget *spotube_item;
static GtkWidget *tray_action(GtkWidget *menu,const char *name,int id){
 GtkWidget *item=gtk_menu_item_new_with_label(name);
 gtk_menu_shell_append(GTK_MENU_SHELL(menu),item);
 g_signal_connect(item,"activate",G_CALLBACK(clicked),GINT_TO_POINTER(id));
 return item;
}
static void spotube_exited(GPid pid,gint status,gpointer data){
 if(pid==spotube_pid){spotube_pid=0;if(spotube_item)gtk_check_menu_item_set_active(GTK_CHECK_MENU_ITEM(spotube_item),FALSE);}
}
static void toggle_spotube(GtkCheckMenuItem *item,gpointer data){
 if(gtk_check_menu_item_get_active(item)){
  if(!spotube_pid){
   gchar *argv[]={"spotube",NULL};
   if(g_spawn_async(NULL,argv,NULL,G_SPAWN_SEARCH_PATH,NULL,NULL,&spotube_pid,NULL))g_child_watch_add(spotube_pid,spotube_exited,NULL);
   else gtk_check_menu_item_set_active(item,FALSE);
  }
 }else if(spotube_pid){kill(spotube_pid,SIGTERM);spotube_pid=0;}
}
static void init_tray(void){
 if(g_getenv("HEMOPAWS_SMOKE"))return;
 char *icon=g_canonicalize_filename("icon.png",NULL);
 tray=app_indicator_new("hemopaws",icon,APP_INDICATOR_CATEGORY_APPLICATION_STATUS);
 g_free(icon);
 app_indicator_set_title(tray,"HemoPaws");
 GtkWidget *menu=gtk_menu_new();
 status_line=tray_action(menu,"HemoPaws",8);
 tray_action(menu,"Start or pause",1);
 tray_action(menu,"Tasks",15);
 tray_action(menu,"Hide controls",9);
 pet_toggle_item=gtk_menu_item_new_with_label("Hide cat");
 gtk_menu_shell_append(GTK_MENU_SHELL(menu),pet_toggle_item);
 g_signal_connect(pet_toggle_item,"activate",G_CALLBACK(toggle_pet),NULL);
 spotube_item=gtk_check_menu_item_new_with_label("Music (Spotube)");
 gtk_menu_shell_append(GTK_MENU_SHELL(menu),spotube_item);
 g_signal_connect(spotube_item,"toggled",G_CALLBACK(toggle_spotube),NULL);
 tray_action(menu,"Quit HemoPaws",99);
 gtk_widget_show_all(menu);
 app_indicator_set_menu(tray,GTK_MENU(menu));
 app_indicator_set_secondary_activate_target(tray,status_line);
 app_indicator_set_status(tray,APP_INDICATOR_STATUS_ACTIVE);
}
int hp_open(void){
 g_set_prgname("hemopaws");
 g_set_application_name("HemoPaws");
 umask(0077);
 if(!gtk_init_check(NULL,NULL))return 0;
 gtk_window_set_default_icon_from_file("icon.png",NULL);
 char *dir=g_build_filename(g_get_user_state_dir(),"hemopaws",NULL);
 if(g_mkdir_with_parents(dir,0700))return 0;
 char *path=g_build_filename(dir,"desktop.db",NULL);
 guardfd=open(path,O_CREAT|O_RDWR|O_CLOEXEC,0600);
 if(guardfd<0||flock(guardfd,LOCK_EX|LOCK_NB)||sqlite3_open(path,&db)){
   g_printerr("Cannot lock %s. Check whether HemoPaws is running.\n",path);return 0;
 }
 g_free(dir);g_free(path);
 epoch=g_get_monotonic_time();
 start_gaze();
 const char *idle=access("./hp-idle",X_OK)==0?"./hp-idle":(access("./bin/hp-idle",X_OK)==0?"./bin/hp-idle":NULL);
 if(gtk_layer_is_supported()&&idle){
   gchar *argv[]={(gchar*)idle,NULL};int fd;
   if(g_spawn_async_with_pipes(NULL,argv,NULL,0,NULL,NULL,&child,NULL,&fd,NULL,NULL))
     g_unix_fd_add(fd,G_IO_IN|G_IO_HUP,activity,NULL);
 }else if((xdisplay=XOpenDisplay(NULL)))xinfo=XScreenSaverAllocInfo();
 return 1;
}
static sqlite3_stmt *query(const char *sql,int arg,const char *text){
 sqlite3_stmt *st=NULL;
 if(sqlite3_prepare_v2(db,sql,-1,&st,NULL)!=SQLITE_OK)g_error("%s",sqlite3_errmsg(db));
 if(sqlite3_bind_parameter_count(st)>0)sqlite3_bind_int(st,1,arg);
 if(sqlite3_bind_parameter_count(st)>1)sqlite3_bind_text(st,2,text,-1,SQLITE_TRANSIENT);
 return st;
}
int hp_sql(const char *sql,int arg,int entry){
 sqlite3_stmt *st=query(sql,arg,entry?gtk_entry_get_text(GTK_ENTRY(w[entry])):"");
 int rc=sqlite3_step(st);
 int result=rc==SQLITE_ROW?sqlite3_column_int(st,0):0;
 if(rc!=SQLITE_DONE&&rc!=SQLITE_ROW)g_error("%s",sqlite3_errmsg(db));
 sqlite3_finalize(st);return result;
}
static void text(int id,const char *s){
 if(GTK_IS_BUTTON(w[id]))gtk_button_set_label(GTK_BUTTON(w[id]),s);
 else if(GTK_IS_ENTRY(w[id]))gtk_entry_set_text(GTK_ENTRY(w[id]),s);
 else gtk_label_set_text(GTK_LABEL(w[id]),s);
}
void hp_list(int id,const char *sql,int value){
 sqlite3_stmt *st=query(sql,value,GTK_IS_ENTRY(w[148])?gtk_entry_get_text(GTK_ENTRY(w[148])):"");
 GString *s=g_string_new(NULL);
 while(sqlite3_step(st)==SQLITE_ROW){
   const char *line=(const char*)sqlite3_column_text(st,0);
   if(s->len)g_string_append(s,"\n");
   if(line)g_string_append(s,line);
 }
 text(id,s->str);g_string_free(s,TRUE);sqlite3_finalize(st);
}
void hp_widget(int id,int parent,int kind,const char *caption){
 GtkWidget *a=NULL;
 switch(kind){
 case 0:
  a=gtk_window_new(GTK_WINDOW_TOPLEVEL);
  gtk_window_set_title(GTK_WINDOW(a),caption);
  g_signal_connect(a,"delete-event",G_CALLBACK(close_window),NULL);
  break;
 case 1:case 2:a=gtk_box_new(kind==1?GTK_ORIENTATION_VERTICAL:GTK_ORIENTATION_HORIZONTAL,8);break;
 case 3:
  a=gtk_button_new_with_label(caption);
  g_signal_connect(a,"clicked",G_CALLBACK(clicked),GINT_TO_POINTER(id));break;
 case 4:
  a=gtk_label_new(caption);gtk_label_set_xalign(GTK_LABEL(a),0);
  gtk_label_set_line_wrap(GTK_LABEL(a),TRUE);gtk_label_set_max_width_chars(GTK_LABEL(a),48);
  gtk_label_set_selectable(GTK_LABEL(a),id==79||id==30||id==34);break;
 case 5:
  a=gtk_entry_new();gtk_entry_set_placeholder_text(GTK_ENTRY(a),caption);
  gtk_entry_set_max_length(GTK_ENTRY(a),512);
  g_signal_connect(a,"activate",G_CALLBACK(clicked),GINT_TO_POINTER(id));break;
 case 6:a=gtk_notebook_new();break;
 case 7:{
  a=gtk_box_new(GTK_ORIENTATION_VERTICAL,9);
  GtkWidget *scroll=gtk_scrolled_window_new(NULL,NULL);
  gtk_scrolled_window_set_policy(GTK_SCROLLED_WINDOW(scroll),GTK_POLICY_NEVER,GTK_POLICY_AUTOMATIC);
  gtk_container_set_border_width(GTK_CONTAINER(a),14);
  gtk_container_add(GTK_CONTAINER(scroll),a);
  gtk_notebook_append_page(GTK_NOTEBOOK(w[parent]),scroll,gtk_label_new(caption));parent=0;break;
 }
 case 8:{
  a=gtk_combo_box_text_new();char **items=g_strsplit(caption,"|",-1);
  for(int i=0;items[i];i++)gtk_combo_box_text_append_text(GTK_COMBO_BOX_TEXT(a),items[i]);
  g_strfreev(items);
  g_signal_connect(a,"changed",G_CALLBACK(clicked),GINT_TO_POINTER(id));break;
 }
 case 9:a=gtk_check_button_new_with_label(caption);g_signal_connect(a,"toggled",G_CALLBACK(clicked),GINT_TO_POINTER(id));break;
 case 10:
  a=gtk_event_box_new();w[250]=gtk_image_new();gtk_container_add(GTK_CONTAINER(a),w[250]);
  g_signal_connect(a,"motion-notify-event",G_CALLBACK(pet_motion),NULL);
  gtk_widget_add_events(a,GDK_BUTTON1_MOTION_MASK|GDK_BUTTON_PRESS_MASK|GDK_BUTTON_RELEASE_MASK|GDK_SCROLL_MASK);
  g_signal_connect(a,"button-press-event",G_CALLBACK(press),NULL);
  g_signal_connect(a,"button-release-event",G_CALLBACK(press),NULL);
  g_signal_connect(a,"scroll-event",G_CALLBACK(scroll),NULL);break;
 case 11:a=gtk_spin_button_new_with_range(1,180,1);g_signal_connect(a,"value-changed",G_CALLBACK(clicked),GINT_TO_POINTER(id));break;
 case 12:a=gtk_scale_new_with_range(GTK_ORIENTATION_HORIZONTAL,0,100,1);gtk_widget_set_hexpand(a,TRUE);
  g_signal_connect(a,"value-changed",G_CALLBACK(clicked),GINT_TO_POINTER(id));break;
 default:g_error("Unknown widget");
 }
 w[id]=a;
 if(parent){
  if(GTK_IS_BOX(w[parent]))gtk_box_pack_start(GTK_BOX(w[parent]),a,kind==6||kind==12,TRUE,0);
  else gtk_container_add(GTK_CONTAINER(w[parent]),a);
 }
}
void hp_style(int id,const char *name){gtk_widget_set_name(w[id],name);}
void hp_css(const char *css){
 GtkCssProvider *p=gtk_css_provider_new();gtk_css_provider_load_from_data(p,css,-1,NULL);
 gtk_style_context_add_provider_for_screen(gdk_screen_get_default(),GTK_STYLE_PROVIDER(p),800);
 g_object_unref(p);
}
void hp_attach(int main,int pet,int note,int clock){
 GtkWindow *win=GTK_WINDOW(w[pet]);
 gtk_window_set_default_size(GTK_WINDOW(w[main]),540,590);
 gtk_window_set_decorated(win,FALSE);gtk_window_set_keep_above(win,TRUE);
 gtk_window_set_skip_taskbar_hint(win,TRUE);gtk_window_set_accept_focus(win,FALSE);
 gtk_window_set_resizable(win,FALSE);
 GdkVisual *v=gdk_screen_get_rgba_visual(gdk_screen_get_default());
 if(v)gtk_widget_set_visual(w[pet],v);
 if(gtk_layer_is_supported()){
  gtk_layer_init_for_window(win);gtk_layer_set_namespace(win,"hemopaws");
  gtk_layer_set_layer(win,GTK_LAYER_SHELL_LAYER_TOP);
  gtk_layer_set_anchor(win,GTK_LAYER_SHELL_EDGE_BOTTOM,TRUE);
  gtk_layer_set_anchor(win,GTK_LAYER_SHELL_EDGE_RIGHT,TRUE);
  gtk_layer_set_margin(win,GTK_LAYER_SHELL_EDGE_BOTTOM,26);
  gtk_layer_set_margin(win,GTK_LAYER_SHELL_EDGE_RIGHT,26);
 }else { GdkRectangle r; gdk_monitor_get_workarea(gdk_display_get_monitor(gdk_display_get_default(),0),&r); if(xdisplay){r.width=MIN(r.width,DisplayWidth(xdisplay,DefaultScreen(xdisplay)));r.height=MIN(r.height,DisplayHeight(xdisplay,DefaultScreen(xdisplay)));} gtk_window_move(win,r.x+MAX(0,r.width-340),r.y+MAX(0,r.height-355)); }
 GtkLabel *l=GTK_LABEL(gtk_bin_get_child(GTK_BIN(w[note])));
 gtk_label_set_max_width_chars(l,24);gtk_label_set_ellipsize(l,PANGO_ELLIPSIZE_END);
 gtk_widget_add_events(w[clock],GDK_SCROLL_MASK|GDK_BUTTON1_MOTION_MASK|GDK_BUTTON_PRESS_MASK);
 g_signal_connect(w[clock],"button-press-event",G_CALLBACK(drag_start),NULL);
 g_signal_connect(w[clock],"motion-notify-event",G_CALLBACK(drag_move),NULL);
 g_signal_connect(w[clock],"scroll-event",G_CALLBACK(scroll),NULL);
 g_signal_connect(w[10],"key-press-event",G_CALLBACK(key),NULL);
 g_signal_connect(w[10],"key-release-event",G_CALLBACK(key),NULL);
 g_signal_connect(w[10],"focus-out-event",G_CALLBACK(focus_out),NULL);
 // Connect text inputs directly too: some GTK backends consume key events before they bubble to the window.
 GtkWidget *inputs[]={w[24],w[64],w[148],w[68],w[69],w[70],w[71]};
 for(guint i=0;i<G_N_ELEMENTS(inputs);i++)if(inputs[i]){
  g_signal_connect(inputs[i],"key-press-event",G_CALLBACK(key),NULL);
  g_signal_connect(inputs[i],"key-release-event",G_CALLBACK(key),NULL);
  g_signal_connect(inputs[i],"focus-out-event",G_CALLBACK(focus_out),NULL);
 }
 gtk_widget_show_all(w[main]);gtk_widget_show_all(w[pet]);loading=FALSE;init_tray();
}
void hp_show(int id,int visible){
 if(visible)gtk_window_present(GTK_WINDOW(w[id]));else { if(id==10)clear_in_app_keys(); gtk_widget_hide(w[id]); }
}
int hp_get(int id){
 GtkWidget *a=w[id];
 if(!a)return 0;
 if(GTK_IS_COMBO_BOX(a))return gtk_combo_box_get_active(GTK_COMBO_BOX(a));
 if(GTK_IS_SPIN_BUTTON(a))return gtk_spin_button_get_value_as_int(GTK_SPIN_BUTTON(a));
 if(GTK_IS_RANGE(a))return gtk_range_get_value(GTK_RANGE(a));
 if(GTK_IS_ENTRY(a))return gtk_entry_get_text_length(GTK_ENTRY(a));
 return gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(a));
}
void hp_set(int id,int value){
 GtkWidget *a=w[id];
 if(GTK_IS_COMBO_BOX(a))gtk_combo_box_set_active(GTK_COMBO_BOX(a),value);
 else if(GTK_IS_SPIN_BUTTON(a))gtk_spin_button_set_value(GTK_SPIN_BUTTON(a),value);
 else if(GTK_IS_RANGE(a))gtk_range_set_value(GTK_RANGE(a),value);
 else if(GTK_IS_ENTRY(a))gtk_entry_set_text(GTK_ENTRY(a),"");
 else gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(a),value);
}
void hp_text(int id,const char *caption){text(id,caption);}
void hp_timer(int id,const char *mode,int seconds){
 char t[80];g_snprintf(t,sizeof t,"%s  %02d:%02d",mode,seconds/60,seconds%60);text(id,t);
 if(id==13&&status_line)gtk_menu_item_set_label(GTK_MENU_ITEM(status_line),t);
}
int hp_poll(void){
 while(gtk_events_pending())gtk_main_iteration_do(FALSE);
 if(!g_queue_is_empty(&events))return GPOINTER_TO_INT(g_queue_pop_head(&events));
 g_usleep(16000);return 0;
}
int hp_now(void){return (g_get_monotonic_time()-epoch)/1000;}
int hp_pose(void){
 if(held)return 2;
 // Typing pose comes only from transient in-app key events; cursor motion/clicks never force it.
 if(__atomic_load_n(&key_bits,__ATOMIC_RELAXED))return 1;
 if(g_get_monotonic_time()-last_key_time<140000)return 1;
 return 0;
}
static cairo_surface_t *surface;
cairo_t *hp_canvas(int width,int height){
 surface=cairo_image_surface_create(CAIRO_FORMAT_ARGB32,width,height);
 return cairo_create(surface);
}
static void input_shape(cairo_surface_t *s){
 if(pet_hidden||grabbed||!w[11]||!gtk_widget_get_realized(w[11]))return;
 if(!s||cairo_surface_status(s)!=CAIRO_STATUS_SUCCESS)return;
 int x=0,y=0;
 if(!gtk_widget_translate_coordinates(w[250],w[11],0,0,&x,&y))return;
 cairo_region_t *region=gdk_cairo_region_create_from_surface(s);
 if(!region)return;
 x+=(gtk_widget_get_allocated_width(w[250])-cairo_image_surface_get_width(s))/2;
 y+=(gtk_widget_get_allocated_height(w[250])-cairo_image_surface_get_height(s))/2;
 cairo_region_translate(region,x,y);
 const int ids[]={15,14,8};
 for(unsigned i=0;i<G_N_ELEMENTS(ids);i++){
  GtkWidget *button=w[ids[i]];
  if(button&&gtk_widget_get_visible(button)&&gtk_widget_get_mapped(button)&&
   gtk_widget_translate_coordinates(button,w[11],0,0,&x,&y)){
   cairo_rectangle_int_t rect={x,y,gtk_widget_get_allocated_width(button),gtk_widget_get_allocated_height(button)};
   cairo_region_union_rectangle(region,&rect);
  }
 }
 gtk_widget_input_shape_combine_region(w[11],region);
 cairo_region_destroy(region);
}
void hp_present(cairo_t *cr){
 input_shape(surface);
 cairo_destroy(cr);gtk_image_set_from_surface(GTK_IMAGE(w[250]),surface);cairo_surface_destroy(surface);
}
int hp_smoke(void){return g_getenv("HEMOPAWS_SMOKE")!=NULL;}
void hp_close(void){
 clear_in_app_keys();
 g_atomic_int_set(&gaze_stop,1);
 if(tray){app_indicator_set_status(tray,APP_INDICATOR_STATUS_PASSIVE);g_object_unref(tray);}
 if(child)kill(child,SIGTERM);
 if(xinfo)XFree(xinfo);
 if(xdisplay)XCloseDisplay(xdisplay);
 sqlite3_close(db);close(guardfd);
}
#include <pulse/simple.h>
static GAsyncQueue *audio;
static gpointer play(gpointer data){
 pa_sample_spec spec={PA_SAMPLE_S16NE,22050,1};
 pa_buffer_attr attr={UINT32_MAX,4410,UINT32_MAX,UINT32_MAX,UINT32_MAX};
 pa_simple *out=NULL;
 for(;;){
  // Wait briefly for the UI thread to produce the next 20 ms block; if it stalls
  // (window click, GTK redraw), write silence so PulseAudio never underruns.
  void *block=g_async_queue_timeout_pop(audio,20000);
  if(!out)out=pa_simple_new(NULL,"HemoPaws",PA_STREAM_PLAYBACK,NULL,"Desk",&spec,NULL,&attr,NULL);
  short silence[441]={0};
  const void *data=block?block:silence;
  if(out&&pa_simple_write(out,data,882,NULL)<0){pa_simple_free(out);out=NULL;}
  if(!out)g_usleep(250000);
  g_free(block);
 }
 return NULL;
}
int hp_room(void){return !audio||g_async_queue_length(audio)<4;}
void hp_push(const short *buf,size_t len){
 if(len!=441)return;
 if(!audio){audio=g_async_queue_new();g_thread_unref(g_thread_new("desk-audio",play,NULL));}
 g_async_queue_push(audio,g_memdup2(buf,882));
}
void hp_web(int,const char *);
void hp_publish(int active,int id){hp_web(active,gtk_entry_get_text(GTK_ENTRY(w[id])));}
void hp_notice(const char *title){
 GtkWidget *d=gtk_message_dialog_new(GTK_WINDOW(w[10]),GTK_DIALOG_DESTROY_WITH_PARENT,GTK_MESSAGE_INFO,GTK_BUTTONS_OK,"%s",title);
 g_signal_connect_swapped(d,"response",G_CALLBACK(gtk_widget_destroy),d);
 gtk_widget_show_all(d);
}
void hp_focus_task(void){
 gtk_notebook_set_current_page(GTK_NOTEBOOK(w[12]),0);
 gtk_window_present(GTK_WINDOW(w[10]));
 gtk_widget_grab_focus(w[24]);
}
int hp_icon_mode(void){return g_getenv("HEMOPAWS_RENDER_ICON")!=NULL;}
int hp_png(cairo_t *cr){
 cairo_destroy(cr);
 int result=cairo_surface_write_to_png(surface,"icon.png");
 cairo_surface_destroy(surface);
 return result;
}

// ---- Keyboard state: in-app GTK events only (no raw device access, no global key capture) ----
int hp_evdev(void){return 1;}
int hp_keyboard(void){return 1;}
int64_t hp_key_mask(void){
 if(!w[10]||!gtk_widget_get_visible(w[10]))return 0;
 return __atomic_load_n(&key_bits,__ATOMIC_RELAXED);
}
int hp_mouse_down(void){
 if(xdisplay){
  Window root,child;int rx,ry,wx,wy;unsigned int mask=0;
  if(XQueryPointer(xdisplay,DefaultRootWindow(xdisplay),&root,&child,&rx,&ry,&wx,&wy,&mask))return (mask&Button1Mask)?1:0;
 }
 return 0;
}
// ---- Cursor gaze via Hyprland (throttled background poll, cached) ----
static gint parse_json_int(const char *s,const char *key){
 const char *p=strstr(s,key);if(!p)return 0;p+=strlen(key);
 while(*p==' '||*p==':'||*p=='\t')p++;
 return (gint)g_ascii_strtoll(p,NULL,10);
}
static gpointer gaze_loop(gpointer data){
 while(!g_atomic_int_get(&gaze_stop)){
  gchar *out=NULL;int status=0;
  if(g_spawn_command_line_sync("hyprctl cursorpos -j", &out, NULL, &status, NULL)&&status==0&&out){
   gint cx=parse_json_int(out,"\"x\""),cy=parse_json_int(out,"\"y\"");
   gint wx=g_atomic_int_get(&cat_cx),wy=g_atomic_int_get(&cat_cy);
   gint hw=g_atomic_int_get(&cat_hw),hh=g_atomic_int_get(&cat_hh);
   if(hw>0&&hh>0){
    gint gx=CLAMP((int)lround((double)(cx-wx)*100.0/hw),-100,100);
    gint gy=CLAMP((int)lround((double)(cy-wy)*100.0/hh),-100,100);
    g_atomic_int_set(&gaze_x,gx);g_atomic_int_set(&gaze_y,gy);
   }
  }
  g_free(out);
  g_usleep(250000); // 4 Hz
 }
 return NULL;
}
static void start_gaze(void){
 if(!g_find_program_in_path("hyprctl"))return;
 GThread *t=g_thread_new("hp-gaze",gaze_loop,NULL);g_thread_unref(t);
}
int hp_gaze_x(void){return g_atomic_int_get(&gaze_x);}
int hp_gaze_y(void){return g_atomic_int_get(&gaze_y);}
int hp_local_time(void){time_t t=time(NULL);struct tm tm;localtime_r(&t,&tm);return tm.tm_hour*3600+tm.tm_min*60+tm.tm_sec;}

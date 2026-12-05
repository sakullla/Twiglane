#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // 交互式变基时 Git 把本程序当作编辑器调用：处理完即退出，不启动界面。
    twiglane_lib::handle_rebase_editor();
    twiglane_lib::handle_ssh_host_key_callback();
    twiglane_lib::mark_process_start();
    twiglane_lib::run();
}

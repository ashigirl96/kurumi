# browser-harness script. env: TAB (id printed by open.py).
# A tab from open_in_profile counts as borrowed, so it has to be switched to before it can be closed.
import os
switch_tab(os.environ["TAB"])
close_tab(os.environ["TAB"])
release_tabs()
print("closed", os.environ["TAB"])

# browser-harness script. env: PROFILE (Brave profile directory, e.g. "Profile 2").
# Opens the one work tab that later scripts reuse as their current tab. Prints its id for close.py.
import os
exec(open(os.environ["BH_HOME"] + "/../prelude.py").read())
print("TAB", open_in_profile(os.environ["PROFILE"], "about:blank"))

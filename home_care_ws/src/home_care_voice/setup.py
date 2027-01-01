from glob import glob
from setuptools import setup

setup(
    name="home_care_voice",
    version="1.0.0",
    packages=["home_care_voice"],
    data_files=[("share/ament_index/resource_index/packages", ["resource/home_care_voice"]),
                ("share/home_care_voice", ["package.xml"]),
                ("share/home_care_voice/config", ["config/fixed_commands.txt"]),
                ("share/home_care_voice/launch", glob("launch/*.launch.py")),
                ("share/home_care_voice/scripts", glob("scripts/*"))],
    install_requires=["setuptools"],
    entry_points={"console_scripts": ["voice = home_care_voice.voice_node:main"]},
)
